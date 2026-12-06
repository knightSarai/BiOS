import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { connect as connectLocalClient } from "@tursodatabase/database"
import { connect as connectServerlessClient } from "@tursodatabase/serverless"
import { drizzle as drizzleLocal } from "drizzle-orm/tursodatabase/database"
import { migrate as migrateLocal } from "drizzle-orm/tursodatabase/migrator"
import { drizzle as drizzleServerless } from "drizzle-orm/tursodatabase-serverless"
import { migrate as migrateServerless } from "drizzle-orm/tursodatabase-serverless/migrator"
import { resolveDataPath } from "@knight-os/auth/sqlite"
import {
  now,
  parseUtc,
  secondsBetween,
  type UtcDatetime,
} from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import {
  compactWorkspaceContent,
  createUseCaseContext,
  type CompactionOptions,
} from "@knight-os/data"
import {
  createWithTransaction,
  ensureSchemaVersion,
  type DataDb,
  type WithTransaction,
} from "@knight-os/data/db"
import { migrationsFolder as dataMigrationsFolder } from "@knight-os/data/migrations-folder"
import {
  createTursoPlatformClient,
  tursoDbNameFor,
  type TursoPlatformClient,
  type TursoToken,
} from "./turso-platform"

export type WorkspaceDatabase = {
  db: DataDb
  withTransaction: WithTransaction
  close: () => Promise<void>
}

export type SyncCredentials = {
  url: string
  authToken: string
  expiresAt: UtcDatetime
}

export class SyncNotConfiguredError extends BadRequestError {
  constructor() {
    super("Cloud sync is not configured on this server")
  }
}

export type MigratedConnection = { db: DataDb; close: () => Promise<void> }

export type CloudConnector = (target: {
  url: string
  authToken: string
  migrationsFolder: string
}) => Promise<MigratedConnection>

export type WorkspacePlatform = Pick<
  TursoPlatformClient,
  "ensureDatabase" | "createGroupToken" | "createDatabaseToken"
>

export type TursoRegistryOptions = {
  group?: string
  useTursoDb?: boolean
  connect?: CloudConnector
} & (
  | { organization: string; apiToken: string }
  | { platform: WorkspacePlatform }
)

export type WorkspaceRegistryOptions = {
  dataDir?: string
  migrationsFolder?: string
  turso?: TursoRegistryOptions
}

type OpenedWorkspace = {
  database: WorkspaceDatabase
  dbName: string | null
  hostname: string | null
  tokenExpiresAt: UtcDatetime | null
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const TOKEN_REFRESH_MARGIN_SECONDS = 3600

export const connectLocalWorkspace = async (
  path: string,
  migrationsFolder: string
): Promise<MigratedConnection> => {
  const client = await connectLocalClient(path, { timeout: 5000 })
  try {
    const db = drizzleLocal({ client })
    await migrateLocal(db, { migrationsFolder })
    return { db, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}

const connectCloud: CloudConnector = async ({
  url,
  authToken,
  migrationsFolder,
}) => {
  const client = connectServerlessClient({ url, authToken })
  try {
    const db = drizzleServerless({ client })
    await migrateServerless(db, { migrationsFolder })
    return { db, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}

// Temp-dir callers pass `dataDir` and stay on local files even when Cloud credentials are set.
const resolveTurso = ({
  dataDir,
  turso,
}: WorkspaceRegistryOptions): TursoRegistryOptions | null => {
  if (turso) return turso
  if (dataDir !== undefined) return null
  const organization = process.env.TURSO_ORGANIZATION
  const apiToken = process.env.TURSO_API_TOKEN
  return organization && apiToken ? { organization, apiToken } : null
}

const expiresSoon = (expiresAt: UtcDatetime) =>
  secondsBetween(parseUtc(now()), expiresAt) <= TOKEN_REFRESH_MARGIN_SECONDS

export const createWorkspaceRegistry = (
  options: WorkspaceRegistryOptions = {}
) => {
  const {
    dataDir = resolveDataPath(
      process.env.WORKSPACE_DATABASES_DIR ?? "data/workspaces"
    ),
    migrationsFolder = dataMigrationsFolder,
  } = options
  const turso = resolveTurso(options)
  const mode: "local" | "turso" = turso ? "turso" : "local"
  const group = turso?.group ?? (process.env.TURSO_GROUP || "default")
  const useTursoDb =
    turso?.useTursoDb ?? process.env.TURSO_USE_TURSODB === "true"
  const platform: WorkspacePlatform | null = !turso
    ? null
    : "platform" in turso
      ? turso.platform
      : createTursoPlatformClient({
          organization: turso.organization,
          apiToken: turso.apiToken,
        })
  const connectToCloud = turso?.connect ?? connectCloud

  const scope = new AsyncLocalStorage<ReadonlySet<DataDb>>()
  const opened = new Map<string, OpenedWorkspace>()
  const opening = new Map<string, Promise<OpenedWorkspace>>()
  const sweeping = new Map<string, Promise<unknown>>()
  let groupToken: TursoToken | null = null
  let refreshingGroupToken: Promise<TursoToken> | null = null

  const pathFor = (workspaceId: string) => {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw new Error(`Invalid workspace id for a database file: ${workspaceId}`)
    }
    return join(dataDir, `ws-${workspaceId}.db`)
  }

  const currentGroupToken = (cloud: WorkspacePlatform) => {
    if (groupToken && !expiresSoon(groupToken.expiresAt)) {
      return Promise.resolve(groupToken)
    }
    refreshingGroupToken ??= cloud
      .createGroupToken(group, { expiration: "7d", authorization: "full-access" })
      .then((token) => {
        groupToken = token
        return token
      })
      .finally(() => {
        refreshingGroupToken = null
      })
    return refreshingGroupToken
  }

  const finishOpen = async (
    connection: MigratedConnection
  ): Promise<WorkspaceDatabase> => {
    try {
      await ensureSchemaVersion(connection.db)
    } catch (error) {
      await connection.close()
      throw error
    }
    return {
      db: connection.db,
      withTransaction: createWithTransaction(connection.db, scope),
      close: connection.close,
    }
  }

  const openLocal = async (workspaceId: string): Promise<OpenedWorkspace> => {
    const path = pathFor(workspaceId)
    mkdirSync(dataDir, { recursive: true })
    const database = await finishOpen(await connectLocalWorkspace(path, migrationsFolder))
    return { database, dbName: null, hostname: null, tokenExpiresAt: null }
  }

  const openCloud = async (
    cloud: WorkspacePlatform,
    workspaceId: string
  ): Promise<OpenedWorkspace> => {
    const dbName = tursoDbNameFor(workspaceId)
    const { hostname } = await cloud.ensureDatabase(dbName, {
      group,
      useTursoDb,
    })
    const token = await currentGroupToken(cloud)
    const database = await finishOpen(
      await connectToCloud({
        url: `https://${hostname}`,
        authToken: token.jwt,
        migrationsFolder,
      })
    )
    return { database, dbName, hostname, tokenExpiresAt: token.expiresAt }
  }

  const open = (workspaceId: string) =>
    platform ? openCloud(platform, workspaceId) : openLocal(workspaceId)

  const isUsable = (entry: OpenedWorkspace) =>
    entry.tokenExpiresAt === null || !expiresSoon(entry.tokenExpiresAt)

  const ensureOpened = (workspaceId: string): Promise<OpenedWorkspace> => {
    const cached = opened.get(workspaceId)
    if (cached && isUsable(cached)) return Promise.resolve(cached)

    const pending = opening.get(workspaceId)
    if (pending) return pending

    const next = open(workspaceId)
      .then(async (entry) => {
        const stale = opened.get(workspaceId)
        opened.set(workspaceId, entry)
        if (stale) {
          await sweeping.get(workspaceId)?.catch(() => undefined)
          await stale.database.close().catch(() => undefined)
        }
        return entry
      })
      .finally(() => opening.delete(workspaceId))
    opening.set(workspaceId, next)
    return next
  }

  const ensure = async (workspaceId: string): Promise<WorkspaceDatabase> =>
    (await ensureOpened(workspaceId)).database

  const mintSyncCredentials = async (
    workspaceId: string
  ): Promise<SyncCredentials> => {
    if (!platform) throw new SyncNotConfiguredError()
    const { dbName, hostname } = await ensureOpened(workspaceId)
    if (!dbName || !hostname) throw new SyncNotConfiguredError()
    const token = await platform.createDatabaseToken(dbName, {
      expiration: "1d",
      authorization: "full-access",
    })
    return {
      url: `libsql://${hostname}`,
      authToken: token.jwt,
      expiresAt: token.expiresAt,
    }
  }

  const close = async (workspaceId: string) => {
    await opening.get(workspaceId)?.catch(() => undefined)
    await sweeping.get(workspaceId)?.catch(() => undefined)
    const entry = opened.get(workspaceId)
    if (!entry) return
    opened.delete(workspaceId)
    await entry.database.close()
  }

  const closeAll = async () => {
    const ids = new Set([...opened.keys(), ...opening.keys()])
    await Promise.all([...ids].map(close))
  }

  // Only workspaces already open are swept, so a sweep never opens or migrates a database.
  // One failing workspace never aborts the rest of the sweep, and `close` waits for any
  // in-flight sweep before closing the handle.
  const compactOpenWorkspaces = async (options?: CompactionOptions) => {
    const results = []
    for (const [workspaceId, entry] of [...opened]) {
      if (opened.get(workspaceId) !== entry) continue
      const ctx = createUseCaseContext({
        workspaceId,
        db: entry.database.db,
        withTransaction: entry.database.withTransaction,
      })
      const run = compactWorkspaceContent(ctx, options)
      sweeping.set(workspaceId, run)
      try {
        results.push({ workspaceId, ...(await run) })
      } catch (error) {
        results.push({
          workspaceId,
          checked: 0,
          compacted: 0,
          results: [],
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        if (sweeping.get(workspaceId) === run) sweeping.delete(workspaceId)
      }
    }
    return results
  }

  return {
    mode,
    dataDir,
    pathFor,
    ensure,
    mintSyncCredentials,
    close,
    closeAll,
    compactOpenWorkspaces,
  }
}

export type WorkspaceRegistry = ReturnType<typeof createWorkspaceRegistry>

export const workspaceRegistry = createWorkspaceRegistry()

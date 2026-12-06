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
  normalizeTursoDbPrefix,
  tursoDbNameFor,
  type TursoPlatformClient,
  type TursoToken,
} from "./turso-platform"
import { logger } from "#services"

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
  dbPrefix?: string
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

export type WorkspaceLease = {
  database: WorkspaceDatabase
  release: () => void
}

type OpenedWorkspace = {
  database: WorkspaceDatabase
  dbName: string | null
  hostname: string | null
  tokenExpiresAt: UtcDatetime | null
  leases: number
  retired: boolean
}

type OpenedMeta = Pick<OpenedWorkspace, "dbName" | "hostname" | "tokenExpiresAt">

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const TOKEN_REFRESH_MARGIN_SECONDS = 3600
const DEFAULT_COMPACTION_INTERVAL_MS = 5 * 60_000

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
  if (Boolean(organization) !== Boolean(apiToken)) {
    throw new Error(
      "Incomplete Turso configuration: both TURSO_ORGANIZATION and TURSO_API_TOKEN must be set"
    )
  }
  return organization && apiToken ? { organization, apiToken } : null
}

const expiresSoon = (expiresAt: UtcDatetime) =>
  secondsBetween(parseUtc(now()), expiresAt) <= TOKEN_REFRESH_MARGIN_SECONDS

const stillValid = (entry: OpenedWorkspace) =>
  entry.tokenExpiresAt !== null &&
  secondsBetween(parseUtc(now()), entry.tokenExpiresAt) > 0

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
  const dbPrefix = turso
    ? normalizeTursoDbPrefix(turso.dbPrefix ?? process.env.TURSO_DB_PREFIX)
    : ""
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
  const retired = new Set<OpenedWorkspace>()
  let sweepTimer: ReturnType<typeof setInterval> | null = null
  let sweepRunning = false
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

  const closeRetired = async (entry: OpenedWorkspace) => {
    if (!retired.delete(entry)) return
    await entry.database.close().catch(() => undefined)
  }

  const lease = (entry: OpenedWorkspace) => {
    entry.leases += 1
    let released = false
    return () => {
      if (released) return
      released = true
      entry.leases -= 1
      if (entry.retired && entry.leases === 0) void closeRetired(entry)
    }
  }

  const retire = async (entry: OpenedWorkspace) => {
    entry.retired = true
    retired.add(entry)
    if (entry.leases === 0) await closeRetired(entry)
  }

  const finishOpen = async (
    connection: MigratedConnection,
    meta: OpenedMeta
  ): Promise<OpenedWorkspace> => {
    try {
      await ensureSchemaVersion(connection.db)
    } catch (error) {
      await connection.close()
      throw error
    }
    const withTransaction = createWithTransaction(connection.db, scope)
    const entry: OpenedWorkspace = {
      ...meta,
      leases: 0,
      retired: false,
      database: {
        db: connection.db,
        withTransaction: async (fn) => {
          const release = lease(entry)
          try {
            return await withTransaction(fn)
          } finally {
            release()
          }
        },
        close: connection.close,
      },
    }
    return entry
  }

  const openLocal = async (workspaceId: string): Promise<OpenedWorkspace> => {
    const path = pathFor(workspaceId)
    mkdirSync(dataDir, { recursive: true })
    return finishOpen(await connectLocalWorkspace(path, migrationsFolder), {
      dbName: null,
      hostname: null,
      tokenExpiresAt: null,
    })
  }

  const openCloud = async (
    cloud: WorkspacePlatform,
    workspaceId: string
  ): Promise<OpenedWorkspace> => {
    const dbName = tursoDbNameFor(workspaceId, dbPrefix)
    const { hostname } = await cloud.ensureDatabase(dbName, {
      group,
      useTursoDb,
    })
    const token = await currentGroupToken(cloud)
    return finishOpen(
      await connectToCloud({
        url: `https://${hostname}`,
        authToken: token.jwt,
        migrationsFolder,
      }),
      { dbName, hostname, tokenExpiresAt: token.expiresAt }
    )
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
      .then(
        async (entry) => {
          const stale = opened.get(workspaceId)
          opened.set(workspaceId, entry)
          if (stale) await retire(stale)
          return entry
        },
        (error: unknown) => {
          const current = opened.get(workspaceId)
          if (current && stillValid(current)) return current
          throw error
        }
      )
      .finally(() => opening.delete(workspaceId))
    opening.set(workspaceId, next)
    return next
  }

  const ensure = async (workspaceId: string): Promise<WorkspaceDatabase> =>
    (await ensureOpened(workspaceId)).database

  // Holds the handle open across a token refresh until `release`, so a request that resolved
  // it never runs on a closed client.
  const acquire = async (workspaceId: string): Promise<WorkspaceLease> => {
    const entry = await ensureOpened(workspaceId)
    if (entry.retired) return acquire(workspaceId)
    return { database: entry.database, release: lease(entry) }
  }

  const mintSyncCredentials = async (
    workspaceId: string
  ): Promise<SyncCredentials> => {
    if (!platform) throw new SyncNotConfiguredError()
    const { dbName, hostname } = await ensureOpened(workspaceId)
    if (!dbName || !hostname) throw new SyncNotConfiguredError()
    const token = await platform.createDatabaseToken(dbName, {
      expiration: "1h",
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
    await Promise.all([...retired].map(closeRetired))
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
      const release = lease(entry)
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
        release()
      }
    }
    return results
  }

  const runCompactionSweep = async () => {
    if (sweepRunning) return
    sweepRunning = true
    try {
      for (const result of await compactOpenWorkspaces()) {
        if ("error" in result) {
          logger.warn(
            { workspaceId: result.workspaceId, error: result.error },
            "Workspace content compaction failed"
          )
        }
      }
    } finally {
      sweepRunning = false
    }
  }

  const startCompactionSweep = (intervalMs = DEFAULT_COMPACTION_INTERVAL_MS) => {
    if (sweepTimer) return
    sweepTimer = setInterval(() => void runCompactionSweep(), intervalMs)
    sweepTimer.unref()
  }

  const stopCompactionSweep = () => {
    if (!sweepTimer) return
    clearInterval(sweepTimer)
    sweepTimer = null
  }

  return {
    mode,
    dataDir,
    pathFor,
    ensure,
    acquire,
    mintSyncCredentials,
    close,
    closeAll,
    compactOpenWorkspaces,
    startCompactionSweep,
    stopCompactionSweep,
  }
}

export type WorkspaceRegistry = ReturnType<typeof createWorkspaceRegistry>

export const workspaceRegistry = createWorkspaceRegistry()

const isTestRuntime =
  process.env.VITEST !== undefined || process.env.NODE_ENV === "test"

// Re-raises the signal once the handles close, so the default exit still happens when
// nothing else listens for it.
const closeOnSignal = (signal: NodeJS.Signals) => {
  process.once(signal, () => {
    workspaceRegistry.stopCompactionSweep()
    void workspaceRegistry.closeAll().finally(() => {
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    })
  })
}

if (!isTestRuntime) {
  workspaceRegistry.startCompactionSweep()
  closeOnSignal("SIGTERM")
  closeOnSignal("SIGINT")
}

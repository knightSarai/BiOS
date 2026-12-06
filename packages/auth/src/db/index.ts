import { eq } from "drizzle-orm"
import {
  createClient,
  type InArgs,
  type InStatement,
} from "@tursodatabase/serverless/compat"
import type { UtcDatetime } from "@knight-os/core/datetime"
import {
  createBetterSqliteLibsqlClient,
  openSqlite,
  resolveAppDatabasePath,
  type LibsqlClient,
} from "../sqlite"
import { constructAuthDb, migrateAuthClient } from "./libsql"
import {
  defaultTursoAppDb,
  resetDefaultTursoAppDb,
  tokenExpiresSoon,
  tokenStillValid,
  type TursoAppDbCoordinator,
} from "./turso-app-db"

import * as schema from "./schema"
export * from "./schema"
export { AUTH_MIGRATIONS_TABLE } from "./libsql"

export type CloudClientFactory = (target: {
  url: string
  authToken: string
}) => LibsqlClient

export type AuthDbOptions = {
  localPath?: string
  turso?: TursoAppDbCoordinator
  createCloudClient?: CloudClientFactory
}

type OpenedClient = { client: LibsqlClient; expiresAt: UtcDatetime | null }

type Source =
  | { mode: "local"; path: string }
  | { mode: "turso"; coordinator: TursoAppDbCoordinator }

// A refresh starts an hour before the old token expires, so closing the old client after
// half that leaves in-flight requests on a still-valid token.
const RETIRED_CLOSE_DELAY_MS = 30 * 60_000

const resolveSource = (options: AuthDbOptions): Source => {
  if (options.turso) return { mode: "turso", coordinator: options.turso }
  if (options.localPath !== undefined) {
    return { mode: "local", path: options.localPath }
  }
  const coordinator = defaultTursoAppDb()
  return coordinator
    ? { mode: "turso", coordinator }
    : { mode: "local", path: resolveAppDatabasePath() }
}

const createLazyAuthClient = (options: AuthDbOptions): LibsqlClient => {
  const createCloudClient = options.createCloudClient ?? createClient
  let source: Source | null = null
  let current: OpenedClient | null = null
  let opening: Promise<OpenedClient> | null = null
  let migrated: Promise<void> | null = null
  let generation = 0
  const retired = new Map<LibsqlClient, ReturnType<typeof setTimeout>>()

  const migrateOnce = (client: LibsqlClient) => {
    migrated ??= migrateAuthClient(client).catch((error: unknown) => {
      migrated = null
      throw error
    })
    return migrated
  }

  const openClient = async (from: Source): Promise<OpenedClient> => {
    if (from.mode === "local") {
      return {
        client: createBetterSqliteLibsqlClient(openSqlite(from.path)),
        expiresAt: null,
      }
    }
    const target = await from.coordinator.target()
    return {
      client: createCloudClient({ url: target.url, authToken: target.authToken }),
      expiresAt: target.expiresAt,
    }
  }

  const open = async (): Promise<OpenedClient> => {
    source ??= resolveSource(options)
    const opened = await openClient(source)
    try {
      await migrateOnce(opened.client)
    } catch (error) {
      opened.client.close()
      throw error
    }
    return opened
  }

  const retire = (stale: OpenedClient) => {
    const timer = setTimeout(() => {
      retired.delete(stale.client)
      stale.client.close()
    }, RETIRED_CLOSE_DELAY_MS)
    timer.unref()
    retired.set(stale.client, timer)
  }

  const isUsable = (opened: OpenedClient) =>
    opened.expiresAt === null || !tokenExpiresSoon(opened.expiresAt)

  const ensure = async (): Promise<LibsqlClient> => {
    if (current && isUsable(current)) return current.client
    if (!opening) {
      const openGeneration = generation
      opening = open()
        .then(
          (next) => {
            if (openGeneration !== generation) {
              next.client.close()
              throw new Error("Auth database was closed while opening")
            }
            const stale = current
            current = next
            if (stale) retire(stale)
            return next
          },
          (error: unknown) => {
            if (
              openGeneration === generation &&
              current?.expiresAt &&
              tokenStillValid(current.expiresAt)
            ) {
              return current
            }
            throw error
          }
        )
        .finally(() => {
          opening = null
        })
    }
    return (await opening).client
  }

  return {
    execute: async (statement: InStatement, args?: InArgs) => {
      const client = await ensure()
      return typeof statement === "string"
        ? client.execute(statement, args)
        : client.execute(statement)
    },
    batch: async (statements, mode) => (await ensure()).batch(statements, mode),
    migrate: async (statements) => (await ensure()).migrate(statements),
    transaction: async (mode) => (await ensure()).transaction(mode),
    close: () => {
      generation += 1
      for (const [client, timer] of retired) {
        clearTimeout(timer)
        client.close()
      }
      retired.clear()
      current?.client.close()
      current = null
      migrated = null
      source = null
    },
  }
}

export const createAuthDb = (options: AuthDbOptions = {}) =>
  constructAuthDb(createLazyAuthClient(options))

export const db = createAuthDb()

export type DB = typeof db

// The next query reopens the database, reading APP_DATABASE_PATH and TURSO_* again.
export const resetAuthDb = () => {
  db.$client.close()
  resetDefaultTursoAppDb()
}

export const promoteToAdmin = async (userId: string) =>
  db
    .update(schema.users)
    .set({ role: "admin" })
    .where(eq(schema.users.id, userId))

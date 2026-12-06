import { fileURLToPath } from "node:url"
import { connect as connectServerlessClient } from "@tursodatabase/serverless"
import * as driverCore from "drizzle-orm/libsql/driver-core"
import type { LibSQLDatabase } from "drizzle-orm/libsql/driver-core"
import { migrate as migrateLibsql } from "drizzle-orm/libsql/migrator"
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import { drizzle as drizzleServerless } from "drizzle-orm/tursodatabase-serverless"
import { migrate as migrateServerless } from "drizzle-orm/tursodatabase-serverless/migrator"
import {
  createBetterSqliteLibsqlClient,
  openSqlite,
  resolveAppDatabasePath,
  type LibsqlClient,
} from "@knight-os/auth/sqlite"
import {
  defaultTursoAppDb,
  resetDefaultTursoAppDb,
  tokenExpiresSoon,
  tokenStillValid,
  type TursoAppDbCoordinator,
} from "@knight-os/auth/turso"
import type { UtcDatetime } from "@knight-os/core/datetime"

export const APP_MIGRATIONS_TABLE = "__drizzle_migrations_app"

export const appMigrationsFolder = fileURLToPath(
  new URL("./migrations", import.meta.url)
)

export type AppDB = SQLiteAsyncDatabase<"async", unknown>
export type AppDBOrTx =
  | AppDB
  | Parameters<Parameters<AppDB["transaction"]>[0]>[0]

export type AppConnection = { db: AppDB; close: () => Promise<void> }

export type AppCloudConnector = (target: {
  url: string
  authToken: string
  runMigrations: boolean
}) => Promise<AppConnection>

export type AppDbHandleOptions = {
  localPath?: string
  turso?: TursoAppDbCoordinator
  connect?: AppCloudConnector
}

type OpenedApp = AppConnection & { expiresAt: UtcDatetime | null }

type Source =
  | { mode: "local"; path: string }
  | { mode: "turso"; coordinator: TursoAppDbCoordinator }

// `drizzle-orm/libsql` imports `@libsql/client` at load time; `construct` is the same
// factory without that import, but its typings mark it internal.
const constructLibsql = (
  driverCore as unknown as {
    construct: (client: LibsqlClient) => LibSQLDatabase
  }
).construct

// A refresh starts an hour before the old token expires, so closing the old connection
// after half that leaves in-flight requests on a still-valid token.
const RETIRED_CLOSE_DELAY_MS = 30 * 60_000

const assertMigrated = (result: unknown) => {
  if (result !== undefined) {
    throw new Error(`App database migration failed: ${JSON.stringify(result)}`)
  }
}

export const connectLocalAppDb = async (
  path: string,
  { runMigrations = true }: { runMigrations?: boolean } = {}
): Promise<AppConnection> => {
  const client = createBetterSqliteLibsqlClient(openSqlite(path))
  try {
    const db = constructLibsql(client)
    if (runMigrations) {
      assertMigrated(
        await migrateLibsql(db, {
          migrationsFolder: appMigrationsFolder,
          migrationsTable: APP_MIGRATIONS_TABLE,
        })
      )
    }
    return {
      db,
      close: async () => {
        client.close()
      },
    }
  } catch (error) {
    client.close()
    throw error
  }
}

const connectCloud: AppCloudConnector = async ({
  url,
  authToken,
  runMigrations,
}) => {
  const client = connectServerlessClient({ url, authToken })
  try {
    const db = drizzleServerless({ client })
    if (runMigrations) {
      assertMigrated(
        await migrateServerless(db, {
          migrationsFolder: appMigrationsFolder,
          migrationsTable: APP_MIGRATIONS_TABLE,
        })
      )
    }
    return { db, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}

const resolveSource = (options: AppDbHandleOptions): Source => {
  if (options.turso) return { mode: "turso", coordinator: options.turso }
  if (options.localPath !== undefined) {
    return { mode: "local", path: options.localPath }
  }
  const coordinator = defaultTursoAppDb()
  return coordinator
    ? { mode: "turso", coordinator }
    : { mode: "local", path: resolveAppDatabasePath() }
}

export const createAppDbHandle = (options: AppDbHandleOptions = {}) => {
  const connectToCloud = options.connect ?? connectCloud
  let source: Source | null = null
  let current: OpenedApp | null = null
  let opening: Promise<OpenedApp> | null = null
  let migrated = false
  const retired = new Map<OpenedApp, ReturnType<typeof setTimeout>>()

  const open = async (): Promise<OpenedApp> => {
    source ??= resolveSource(options)
    const runMigrations = !migrated
    if (source.mode === "local") {
      const connection = await connectLocalAppDb(source.path, { runMigrations })
      migrated = true
      return { ...connection, expiresAt: null }
    }
    const target = await source.coordinator.target()
    const connection = await connectToCloud({
      url: target.url,
      authToken: target.authToken,
      runMigrations,
    })
    migrated = true
    return { ...connection, expiresAt: target.expiresAt }
  }

  const retire = (stale: OpenedApp) => {
    const timer = setTimeout(() => {
      retired.delete(stale)
      void stale.close().catch(() => undefined)
    }, RETIRED_CLOSE_DELAY_MS)
    timer.unref()
    retired.set(stale, timer)
  }

  const isUsable = (opened: OpenedApp) =>
    opened.expiresAt === null || !tokenExpiresSoon(opened.expiresAt)

  const get = async (): Promise<AppDB> => {
    if (current && isUsable(current)) return current.db
    opening ??= open()
      .then(
        (next) => {
          const stale = current
          current = next
          if (stale) retire(stale)
          return next
        },
        (error: unknown) => {
          if (current?.expiresAt && tokenStillValid(current.expiresAt)) {
            return current
          }
          throw error
        }
      )
      .finally(() => {
        opening = null
      })
    return (await opening).db
  }

  const close = async () => {
    await opening?.catch(() => undefined)
    const closing = [...retired].map(([stale, timer]) => {
      clearTimeout(timer)
      return stale.close().catch(() => undefined)
    })
    retired.clear()
    if (current) closing.push(current.close())
    current = null
    migrated = false
    source = null
    await Promise.all(closing)
  }

  return { get, close }
}

export type AppDbHandle = ReturnType<typeof createAppDbHandle>

const appDb = createAppDbHandle()

export const getAppDb = () => appDb.get()

// The next `getAppDb()` reopens the database, reading APP_DATABASE_PATH and TURSO_* again.
export const closeAppDb = async () => {
  await appDb.close()
  resetDefaultTursoAppDb()
}

const isTestRuntime =
  process.env.VITEST !== undefined || process.env.NODE_ENV === "test"

// Re-raises the signal once the handle closes, so the default exit still happens when
// nothing else listens for it.
const closeOnSignal = (signal: NodeJS.Signals) => {
  process.once(signal, () => {
    void closeAppDb().finally(() => {
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    })
  })
}

if (!isTestRuntime) {
  closeOnSignal("SIGTERM")
  closeOnSignal("SIGINT")
}

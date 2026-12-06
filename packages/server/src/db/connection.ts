import { connect as connectServerlessClient } from "@tursodatabase/serverless"
import { sql } from "drizzle-orm"
import * as driverCore from "drizzle-orm/libsql/driver-core"
import type { LibSQLDatabase } from "drizzle-orm/libsql/driver-core"
import { migrate as migrateLibsql } from "drizzle-orm/libsql/migrator"
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import { drizzle as drizzleServerless } from "drizzle-orm/tursodatabase-serverless"
import { migrate as migrateServerless } from "drizzle-orm/tursodatabase-serverless/migrator"
import { resetAuthDb } from "@knight-os/auth/db"
import {
  assertNotLegacyControlPlane,
  migrateRaceSafely,
  resolveMigrationsFolder,
  type MigrationQuery,
} from "@knight-os/auth/migrations"
import {
  acquireLocalLibsqlClient,
  resolveAppDatabasePath,
  scopeTransactions,
  type LibsqlClient,
} from "@knight-os/auth/sqlite"
import {
  createManagedHandle,
  defaultTursoAppDb,
  resetDefaultTursoAppDb,
  type TursoAppDbCoordinator,
} from "@knight-os/auth/turso"
import type { UtcDatetime } from "@knight-os/core/datetime"

export const APP_MIGRATIONS_TABLE = "__drizzle_migrations_app"

export const appMigrationsFolder = resolveMigrationsFolder({
  moduleUrl: import.meta.url,
  bundleName: "app",
  layout: "folders",
})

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
  refreshBackoffSeconds?: number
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

const assertMigrated = (result: unknown) => {
  if (result !== undefined) {
    throw new Error(`App database migration failed: ${JSON.stringify(result)}`)
  }
}

const queryWith =
  (db: AppDB): MigrationQuery =>
  (statement) =>
    db.all<Record<string, unknown>>(sql.raw(statement))

const migrateAppDb = async (
  db: AppDB,
  migrate: () => Promise<unknown>
) => {
  const query = queryWith(db)
  await assertNotLegacyControlPlane({
    query,
    migrationsTable: APP_MIGRATIONS_TABLE,
    packageTable: "user_settings",
  })
  await migrateRaceSafely({
    query,
    migrationsTable: APP_MIGRATIONS_TABLE,
    migrate: async () => assertMigrated(await migrate()),
  })
}

export const migrateLocalAppClient = async (client: LibsqlClient) => {
  const db = constructLibsql(client)
  await migrateAppDb(db, () =>
    migrateLibsql(db, {
      migrationsFolder: appMigrationsFolder,
      migrationsTable: APP_MIGRATIONS_TABLE,
    })
  )
}

export const connectLocalAppDb = async (
  path: string,
  { runMigrations = true }: { runMigrations?: boolean } = {}
): Promise<AppConnection> => {
  const client = acquireLocalLibsqlClient(path)
  try {
    if (runMigrations) await migrateLocalAppClient(client)
    return {
      db: scopeTransactions(constructLibsql(client)),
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
      await migrateAppDb(db, () =>
        migrateServerless(db, {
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

  const handle = createManagedHandle<Source, OpenedApp>({
    resolveSource: () => resolveSource(options),
    open: async (source, { runMigrations }) => {
      if (source.mode === "local") {
        const connection = await connectLocalAppDb(source.path, { runMigrations })
        return { ...connection, expiresAt: null }
      }
      const target = await source.coordinator.target()
      const connection = await connectToCloud({
        url: target.url,
        authToken: target.authToken,
        runMigrations,
      })
      return { ...connection, expiresAt: target.expiresAt }
    },
    close: (opened) => opened.close(),
    refreshBackoffSeconds: options.refreshBackoffSeconds,
  })

  return {
    get: async (): Promise<AppDB> => (await handle.get()).db,
    close: handle.close,
  }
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

// Re-raises the signal once both control-plane handles close, so the default exit still
// happens when nothing else listens for it.
const closeOnSignal = (signal: NodeJS.Signals) => {
  process.once(signal, () => {
    resetAuthDb()
    void closeAppDb().finally(() => {
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    })
  })
}

if (!isTestRuntime) {
  closeOnSignal("SIGTERM")
  closeOnSignal("SIGINT")
}

import type { DrizzleConfig } from "drizzle-orm"
import * as driverCore from "drizzle-orm/libsql/driver-core"
import type { LibSQLDatabase } from "drizzle-orm/libsql/driver-core"
import { migrate } from "drizzle-orm/libsql/migrator"
import {
  assertNotLegacyControlPlane,
  migrateRaceSafely,
  resolveMigrationsFolder,
  type MigrationQuery,
} from "../migrations"
import { scopeTransactions, type LibsqlClient } from "../sqlite"
import * as schema from "./schema"

export const AUTH_MIGRATIONS_TABLE = "__drizzle_migrations_auth"

export const authMigrationsFolder = resolveMigrationsFolder({
  moduleUrl: import.meta.url,
  bundleName: "auth",
  layout: "journal",
})

type Construct = <TSchema extends Record<string, unknown>>(
  client: LibsqlClient,
  config?: DrizzleConfig<TSchema>
) => LibSQLDatabase<TSchema> & { $client: LibsqlClient }

// `drizzle-orm/libsql` imports `@libsql/client` at load time; `construct` is the same
// factory without that import, but its typings mark it internal.
const construct = (driverCore as unknown as { construct: Construct }).construct

export const constructAuthDb = (client: LibsqlClient) =>
  scopeTransactions(construct(client, { casing: "snake_case", schema }))

const queryWith =
  (client: LibsqlClient): MigrationQuery =>
  async (sql) =>
    (await client.execute(sql)).rows

export const migrateAuthClient = async (client: LibsqlClient) => {
  const query = queryWith(client)
  await assertNotLegacyControlPlane({
    query,
    migrationsTable: AUTH_MIGRATIONS_TABLE,
    packageTable: "users",
  })
  await migrateRaceSafely({
    query,
    migrationsTable: AUTH_MIGRATIONS_TABLE,
    migrate: () =>
      migrate(construct(client), {
        migrationsFolder: authMigrationsFolder,
        migrationsTable: AUTH_MIGRATIONS_TABLE,
      }),
  })
}

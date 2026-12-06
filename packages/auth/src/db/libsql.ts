import { fileURLToPath } from "node:url"
import type { DrizzleConfig } from "drizzle-orm"
import * as driverCore from "drizzle-orm/libsql/driver-core"
import type { LibSQLDatabase } from "drizzle-orm/libsql/driver-core"
import { migrate } from "drizzle-orm/libsql/migrator"
import type { LibsqlClient } from "../sqlite"
import * as schema from "./schema"

export const AUTH_MIGRATIONS_TABLE = "__drizzle_migrations_auth"

export const authMigrationsFolder = fileURLToPath(
  new URL("./migrations", import.meta.url)
)

type Construct = <TSchema extends Record<string, unknown>>(
  client: LibsqlClient,
  config?: DrizzleConfig<TSchema>
) => LibSQLDatabase<TSchema> & { $client: LibsqlClient }

// `drizzle-orm/libsql` imports `@libsql/client` at load time; `construct` is the same
// factory without that import, but its typings mark it internal.
const construct = (driverCore as unknown as { construct: Construct }).construct

export const constructAuthDb = (client: LibsqlClient) =>
  construct(client, { casing: "snake_case", schema })

export const migrateAuthClient = (client: LibsqlClient) =>
  migrate(construct(client), {
    migrationsFolder: authMigrationsFolder,
    migrationsTable: AUTH_MIGRATIONS_TABLE,
  })

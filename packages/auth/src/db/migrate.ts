import { acquireLocalLibsqlClient } from "../sqlite"
import { migrateAuthClient } from "./libsql"

export { AUTH_MIGRATIONS_TABLE, authMigrationsFolder, migrateAuthClient } from "./libsql"

export const migrateAuthDb = async (path: string) => {
  const client = acquireLocalLibsqlClient(path)
  try {
    await migrateAuthClient(client)
  } finally {
    client.close()
  }
}

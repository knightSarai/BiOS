import {
  createBetterSqliteLibsqlClient,
  openSqlite,
} from "../sqlite"
import { migrateAuthClient } from "./libsql"

export { AUTH_MIGRATIONS_TABLE } from "./libsql"

export const migrateAuthDb = async (path: string) => {
  const client = createBetterSqliteLibsqlClient(openSqlite(path))
  try {
    await migrateAuthClient(client)
  } finally {
    client.close()
  }
}

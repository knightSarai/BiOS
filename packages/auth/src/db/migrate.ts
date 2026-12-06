import { fileURLToPath } from "node:url"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrate } from "drizzle-orm/better-sqlite3/migrator"
import { openSqlite } from "../sqlite"

const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url))

export const migrateAuthDb = (path: string) => {
  const sqlite = openSqlite(path)
  try {
    migrate(drizzle({ client: sqlite }), { migrationsFolder })
  } finally {
    sqlite.close()
  }
}

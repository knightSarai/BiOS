import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrate } from "drizzle-orm/better-sqlite3/migrator"
import { migrateAuthDb } from "@knight-os/auth/db/migrate"
import { openSqlite } from "@knight-os/auth/sqlite"

const dataDir = mkdtempSync(join(tmpdir(), "knight-os-test-"))

const authPath = join(dataDir, "auth.db")
process.env.AUTH_DATABASE_PATH = authPath
migrateAuthDb(authPath)

const appPath = join(dataDir, "app.db")
process.env.APP_DATABASE_PATH = appPath
const appSqlite = openSqlite(appPath)
migrate(drizzle({ client: appSqlite }), {
  migrationsFolder: fileURLToPath(new URL("./migrations", import.meta.url)),
})
appSqlite.close()

process.env.WORKSPACE_DATABASES_DIR = join(dataDir, "workspaces")
process.env.BETTER_AUTH_URL = "http://app.bios.localhost:3000"
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters-long"

// The default registry would provision a real Cloud database for every test workspace.
// Only the Cloud suite opts in, reading the credentials kept under TEST_TURSO_*.
for (const key of [
  "TURSO_ORGANIZATION",
  "TURSO_API_TOKEN",
  "TURSO_GROUP",
  "TURSO_USE_TURSODB",
]) {
  const value = process.env[key]
  if (value !== undefined) process.env[`TEST_${key}`] = value
  delete process.env[key]
}

// Upload URLs and minted tokens assert the dev files origin, so a local override must not leak in.
delete process.env.FILES_BASE_URL
delete process.env.FILES_PORT

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateAuthDb } from "@knight-os/auth/db/migrate"
import { connectLocalAppDb } from "./connection"

const dataDir = mkdtempSync(join(tmpdir(), "knight-os-test-"))

const appPath = join(dataDir, "app.db")
process.env.APP_DATABASE_PATH = appPath
delete process.env.AUTH_DATABASE_PATH
await migrateAuthDb(appPath)
await (await connectLocalAppDb(appPath)).close()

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
  "TURSO_DB_PREFIX",
]) {
  const value = process.env[key]
  if (value !== undefined) process.env[`TEST_${key}`] = value
  delete process.env[key]
}

// Upload URLs and minted tokens assert the dev files origin, so a local override must not leak in.
delete process.env.FILES_BASE_URL
delete process.env.FILES_PORT

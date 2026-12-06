import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { migrateAuthDb } from "./migrate"

const appPath = join(mkdtempSync(join(tmpdir(), "knight-os-auth-test-")), "app.db")
process.env.APP_DATABASE_PATH = appPath
delete process.env.AUTH_DATABASE_PATH
// The default app database would open Turso Cloud when these are set.
for (const key of ["TURSO_ORGANIZATION", "TURSO_API_TOKEN", "TURSO_GROUP", "TURSO_USE_TURSODB"]) {
  delete process.env[key]
}
await migrateAuthDb(appPath)

process.env.BETTER_AUTH_URL = "http://localhost:3000"
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters-long"

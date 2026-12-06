import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The server package opens its default stores on import, so point them at a throwaway folder.
const dataDir = mkdtempSync(join(tmpdir(), "knight-os-files-test-"))
process.env.AUTH_DATABASE_PATH = join(dataDir, "auth.db")
process.env.APP_DATABASE_PATH = join(dataDir, "app.db")
process.env.WORKSPACE_DATABASES_DIR = join(dataDir, "workspaces")
process.env.BLOBS_DIR = join(dataDir, "blobs")
process.env.BETTER_AUTH_SECRET = "files-test-secret-at-least-32-characters"
for (const key of [
  "S3_BUCKET",
  "FILES_BASE_URL",
  "FILES_PORT",
  "FILES_HOST",
  "APP_ORIGIN",
  "TURSO_ORGANIZATION",
  "TURSO_API_TOKEN",
  "TURSO_GROUP",
  "TURSO_USE_TURSODB",
]) {
  delete process.env[key]
}

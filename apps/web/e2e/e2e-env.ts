import { tmpdir } from "node:os"
import { join } from "node:path"

const port = Number(process.env.E2E_PORT ?? 3100)
const baseURL = `http://app.bios.localhost:${port}`
const filesPort = Number(process.env.E2E_FILES_PORT ?? port + 1)
const filesBaseURL = `http://uploads.bios.localhost:${filesPort}`
const dataDir = join(tmpdir(), `bios-e2e-${port}`)

const E2E_ADMIN = {
  name: "Admin",
  email: "admin@example.com",
  password: "password123",
} as const

const E2E_WORKSPACE = { name: "E2E", slug: "e2e" } as const

// The suite owns its server, so it never writes into a dev database.
const serverEnv = {
  NODE_ENV: "development",
  // Server-side rendering calls the API on this port.
  PORT: String(port),
  AUTH_DATABASE_PATH: join(dataDir, "auth.db"),
  APP_DATABASE_PATH: join(dataDir, "app.db"),
  WORKSPACE_DATABASES_DIR: join(dataDir, "workspaces"),
  // Uploads land in the run's temp folder and use the local store, never a real bucket or CDN host.
  BLOBS_DIR: join(dataDir, "blobs"),
  S3_BUCKET: "",
  FILES_PORT: String(filesPort),
  FILES_BASE_URL: filesBaseURL,
  FILES_HOST: "",
  APP_ORIGIN: baseURL,
  BETTER_AUTH_URL: baseURL,
  BETTER_AUTH_SECRET: "e2e-only-secret-at-least-32-characters",
  LOG_LEVEL: "warn",
  TURSO_ORGANIZATION: "",
  TURSO_API_TOKEN: "",
  TURSO_GROUP: "",
  TURSO_USE_TURSODB: "",
}

export {
  baseURL,
  dataDir,
  E2E_ADMIN,
  E2E_WORKSPACE,
  filesBaseURL,
  filesPort,
  port,
  serverEnv,
}

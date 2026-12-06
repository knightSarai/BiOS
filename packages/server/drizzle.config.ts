import { existsSync } from "node:fs"
import { defineConfig } from "drizzle-kit"
import { resolveAppDatabasePath, resolveDataPath } from "@knight-os/auth/sqlite"

if (existsSync("../../.env")) process.loadEnvFile("../../.env")

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "sqlite",
  dbCredentials: {
    url: resolveDataPath(resolveAppDatabasePath()),
  },
  migrations: { table: "__drizzle_migrations_app" },
})

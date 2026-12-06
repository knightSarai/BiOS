import { existsSync } from "node:fs"
import { defineConfig } from "drizzle-kit"
import { resolveAppDatabasePath, resolveDataPath } from "./src/sqlite"

if (existsSync("../../.env")) process.loadEnvFile("../../.env")

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "sqlite",
  casing: "snake_case",
  dbCredentials: {
    url: resolveDataPath(resolveAppDatabasePath()),
  },
  migrations: { table: "__drizzle_migrations_auth" },
})

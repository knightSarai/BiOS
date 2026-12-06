import { existsSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

export type MigrationsLayout = "journal" | "folders"

export type MigrationsFolderOptions = {
  moduleUrl: string
  bundleName: string
  layout: MigrationsLayout
}

const MAX_PARENT_LEVELS = 5

// `.output/server/migrations` itself is non-empty, so a folder only counts when it holds
// `<migration>/migration.sql` entries.
const hasMigrations = (folder: string, layout: MigrationsLayout) =>
  layout === "journal"
    ? existsSync(join(folder, "meta", "_journal.json"))
    : existsSync(folder) &&
      readdirSync(folder, { withFileTypes: true }).some(
        (entry) =>
          entry.isDirectory() && existsSync(join(folder, entry.name, "migration.sql"))
      )

// Source runs (dev, vitest, drizzle-kit) keep migrations next to the module. The production
// server bundle has no such folder, so the build copies each package's migrations to
// `.output/server/migrations/<bundleName>`, a few levels above the bundled chunk.
export const resolveMigrationsFolder = ({
  moduleUrl,
  bundleName,
  layout,
}: MigrationsFolderOptions): string => {
  const sourceFolder = fileURLToPath(new URL("./migrations", moduleUrl))
  if (hasMigrations(sourceFolder, layout)) return sourceFolder

  const candidates: string[] = []
  let dir = dirname(fileURLToPath(moduleUrl))
  for (let level = 0; level <= MAX_PARENT_LEVELS; level += 1) {
    const candidate = join(dir, "migrations", bundleName)
    candidates.push(candidate)
    if (hasMigrations(candidate, layout)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  throw new Error(
    `Missing "${bundleName}" migrations folder: looked in ${[sourceFolder, ...candidates].join(", ")}`
  )
}

export type MigrationQuery = (
  sql: string
) => Promise<ReadonlyArray<Record<string, unknown>>>

const LEGACY_MIGRATIONS_TABLE = "__drizzle_migrations"
const TABLE_NAME_PATTERN = /^[A-Za-z0-9_]+$/

const assertTableName = (name: string) => {
  if (!TABLE_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid table name: ${name}`)
  }
  return name
}

const RETRY_DELAYS_MS = [50, 150, 300] as const
const BUSY_PATTERN = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i
const DUPLICATE_DDL_PATTERN = /already exists|duplicate column/i
const MAX_CAUSE_DEPTH = 5

const errorText = (error: unknown): string => {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message)
      const { code } = current as { code?: unknown }
      if (typeof code === "string") parts.push(code)
      current = current.cause
    } else {
      parts.push(String(current))
      current = undefined
    }
  }
  return parts.join("\n")
}

const jittered = (delayMs: number) => delayMs + Math.floor(Math.random() * delayMs)

const isBusy = (error: unknown) => BUSY_PATTERN.test(errorText(error))

const withBusyRetry = async <T>(read: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read()
    } catch (error) {
      const delayMs = RETRY_DELAYS_MS[attempt]
      if (delayMs === undefined || !isBusy(error)) throw error
      await sleep(jittered(delayMs))
    }
  }
}

const tableExists = (query: MigrationQuery, name: string) =>
  withBusyRetry(
    async () =>
      (
        await query(
          `select 1 as found from sqlite_master where type = 'table' and name = '${assertTableName(name)}'`
        )
      ).length > 0
  )

export const appliedMigrationCount = async (
  query: MigrationQuery,
  migrationsTable: string
) => {
  if (!(await tableExists(query, migrationsTable))) return 0
  const [row] = await withBusyRetry(() =>
    query(`select count(*) as n from "${assertTableName(migrationsTable)}"`)
  )
  return Number(row?.n ?? 0)
}

const CONTROL_PLANE_PACKAGES = [
  { migrationsTable: "__drizzle_migrations_auth", packageTable: "users" },
  { migrationsTable: "__drizzle_migrations_app", packageTable: "user_settings" },
] as const

// A database migrated before auth and settings shared one file has the package's tables but
// tracks them in `__drizzle_migrations`, so the new table would re-run CREATE TABLE. An empty
// package table (an aborted drizzle-kit run) tracks nothing either. Both packages share the
// file, so each one checks both before either applies DDL.
export const assertNotLegacyControlPlane = async (query: MigrationQuery) => {
  if (!(await tableExists(query, LEGACY_MIGRATIONS_TABLE))) return
  for (const { migrationsTable, packageTable } of CONTROL_PLANE_PACKAGES) {
    const legacy =
      (await appliedMigrationCount(query, migrationsTable)) === 0 &&
      (await tableExists(query, packageTable))
    if (!legacy) continue
    throw new Error(
      `This control-plane database predates consolidation: auth and settings now share one database ` +
        `tracked by separate migration tables (__drizzle_migrations_auth / __drizzle_migrations_app), ` +
        `but it has "${packageTable}" tracked in ${LEGACY_MIGRATIONS_TABLE}. ` +
        `Delete the legacy data/auth.db and data/app.db files (or recreate the <prefix>app database ` +
        `on Turso Cloud), then restart.`
    )
  }
}

// Concurrent initializers (two processes, or Cloud replicas) can both read an empty migration
// table before either commits. The loser then trips over the winner's tables, which is only
// safe to retry when the migration table proves the winner committed.
export const migrateRaceSafely = async <T>({
  query,
  migrationsTable,
  migrate,
}: {
  query: MigrationQuery
  migrationsTable: string
  migrate: () => Promise<T>
}): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    const before = await appliedMigrationCount(query, migrationsTable)
    try {
      return await migrate()
    } catch (error) {
      const delayMs = RETRY_DELAYS_MS[attempt]
      if (delayMs === undefined) throw error
      const text = errorText(error)
      const retry =
        BUSY_PATTERN.test(text) ||
        (DUPLICATE_DDL_PATTERN.test(text) &&
          (await appliedMigrationCount(query, migrationsTable).catch(() => before)) >
            before)
      if (!retry) throw error
      await sleep(jittered(delayMs))
    }
  }
}

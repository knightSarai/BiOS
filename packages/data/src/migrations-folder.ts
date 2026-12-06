import { existsSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const BUNDLE_NAME = "data"
const MAX_PARENT_LEVELS = 5

// `.output/server/migrations` itself is non-empty, so a folder only counts when it holds
// `<migration>/migration.sql` entries.
const hasMigrations = (folder: string) =>
  existsSync(folder) &&
  readdirSync(folder, { withFileTypes: true }).some(
    (entry) => entry.isDirectory() && existsSync(join(folder, entry.name, "migration.sql"))
  )

// Source runs keep migrations next to this module. The production server bundle has no such
// folder, so the build copies them to `.output/server/migrations/data`, above the bundled chunk.
const resolveMigrationsFolder = (): string => {
  const sourceFolder = fileURLToPath(new URL("./migrations", import.meta.url))
  if (hasMigrations(sourceFolder)) return sourceFolder

  const candidates: string[] = []
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let level = 0; level <= MAX_PARENT_LEVELS; level += 1) {
    const candidate = join(dir, "migrations", BUNDLE_NAME)
    candidates.push(candidate)
    if (hasMigrations(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  throw new Error(
    `Missing "${BUNDLE_NAME}" migrations folder: looked in ${[sourceFolder, ...candidates].join(", ")}`
  )
}

export const migrationsFolder = resolveMigrationsFolder()

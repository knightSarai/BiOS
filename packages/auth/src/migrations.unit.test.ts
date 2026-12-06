import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import {
  migrateRaceSafely,
  resolveMigrationsFolder,
  type MigrationQuery,
} from "./migrations"

const scratchDirs: string[] = []

const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "knight-os-migrations-"))
  scratchDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
})

const touch = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, "{}")
}

describe("resolveMigrationsFolder", () => {
  it("prefers the migrations folder next to the module", () => {
    const root = scratchDir()
    touch(join(root, "db", "migrations", "meta", "_journal.json"))

    expect(
      resolveMigrationsFolder({
        moduleUrl: pathToFileURL(join(root, "db", "libsql.ts")).href,
        bundleName: "auth",
        layout: "journal",
      })
    ).toBe(join(root, "db", "migrations"))
  })

  it("finds the copy a production build places above the bundled chunk", () => {
    const server = join(scratchDir(), ".output", "server")
    touch(join(server, "migrations", "auth", "meta", "_journal.json"))
    touch(join(server, "migrations", "app", "20261024111732_init", "migration.sql"))
    const chunk = pathToFileURL(join(server, "_ssr", "router-abc.mjs")).href

    expect(
      resolveMigrationsFolder({ moduleUrl: chunk, bundleName: "auth", layout: "journal" })
    ).toBe(join(server, "migrations", "auth"))
    expect(
      resolveMigrationsFolder({ moduleUrl: chunk, bundleName: "app", layout: "folders" })
    ).toBe(join(server, "migrations", "app"))
  })

  it("names the missing folder instead of returning a broken path", () => {
    const chunk = pathToFileURL(join(scratchDir(), "server", "_ssr", "router.mjs")).href

    expect(() =>
      resolveMigrationsFolder({ moduleUrl: chunk, bundleName: "data", layout: "folders" })
    ).toThrow('Missing "data" migrations folder')
  })
})

const countingQuery = (counts: number[]) => {
  const queue = [...counts]
  let last = 0
  const query: MigrationQuery = async (sql) => {
    if (sql.startsWith("select 1 as found")) return [{ found: 1 }]
    last = queue.shift() ?? last
    return [{ n: last }]
  }
  return query
}

const sqliteError = (message: string, code: string) =>
  new Error(`Failed query: create table`, {
    cause: Object.assign(new Error(message), { code }),
  })

describe("migrateRaceSafely", () => {
  it("retries a duplicate-table failure once another initializer committed", async () => {
    const migrate = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(sqliteError("table `users` already exists", "SQLITE_ERROR"))
      .mockResolvedValueOnce("done")

    await expect(
      migrateRaceSafely({
        query: countingQuery([0, 1, 1]),
        migrationsTable: "__drizzle_migrations_auth",
        migrate,
      })
    ).resolves.toBe("done")
    expect(migrate).toHaveBeenCalledTimes(2)
  })

  it("rethrows a duplicate-table failure when nothing was committed", async () => {
    const failure = sqliteError("duplicate column name: role", "SQLITE_ERROR")
    const migrate = vi.fn<() => Promise<void>>().mockRejectedValue(failure)

    await expect(
      migrateRaceSafely({
        query: countingQuery([1, 1]),
        migrationsTable: "__drizzle_migrations_auth",
        migrate,
      })
    ).rejects.toBe(failure)
    expect(migrate).toHaveBeenCalledTimes(1)
  })

  it("retries a busy database and gives up after three retries", async () => {
    const busy = sqliteError("database is locked", "SQLITE_BUSY")
    const recovering = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce("done")
    const stuck = vi.fn<() => Promise<void>>().mockRejectedValue(busy)
    const options = { query: countingQuery([0]), migrationsTable: "__drizzle_migrations_app" }

    await expect(migrateRaceSafely({ ...options, migrate: recovering })).resolves.toBe("done")
    await expect(migrateRaceSafely({ ...options, migrate: stuck })).rejects.toBe(busy)
    expect(stuck).toHaveBeenCalledTimes(4)
  })

  it("rethrows any other failure immediately", async () => {
    const failure = new Error("near \"CREAT\": syntax error")
    const migrate = vi.fn<() => Promise<void>>().mockRejectedValue(failure)

    await expect(
      migrateRaceSafely({
        query: countingQuery([0]),
        migrationsTable: "__drizzle_migrations_app",
        migrate,
      })
    ).rejects.toBe(failure)
    expect(migrate).toHaveBeenCalledTimes(1)
  })
})

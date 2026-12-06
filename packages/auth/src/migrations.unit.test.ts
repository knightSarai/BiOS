import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { migrateAuthClient } from "./db/libsql"
import {
  appliedMigrationCount,
  assertNotLegacyControlPlane,
  migrateRaceSafely,
  resolveMigrationsFolder,
  type MigrationQuery,
} from "./migrations"
import { createBetterSqliteLibsqlClient, openSqlite } from "./sqlite"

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

  it("skips the shared migrations folder when a chunk sits directly beside it", () => {
    const server = join(scratchDir(), ".output", "server")
    touch(join(server, "migrations", "auth", "meta", "_journal.json"))
    touch(join(server, "migrations", "app", "20261024111732_init", "migration.sql"))
    touch(join(server, "migrations", "data", "20261205120043_init", "migration.sql"))
    const chunk = pathToFileURL(join(server, "index.mjs")).href

    expect(
      resolveMigrationsFolder({ moduleUrl: chunk, bundleName: "app", layout: "folders" })
    ).toBe(join(server, "migrations", "app"))
    expect(
      resolveMigrationsFolder({ moduleUrl: chunk, bundleName: "auth", layout: "journal" })
    ).toBe(join(server, "migrations", "auth"))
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

  it("rethrows the migration failure when the follow-up count fails too", async () => {
    const failure = sqliteError("table `users` already exists", "SQLITE_ERROR")
    let counts = 0
    const query: MigrationQuery = async (sql) => {
      if (sql.startsWith("select 1 as found")) return [{ found: 1 }]
      counts += 1
      if (counts > 1) throw new Error("connection reset")
      return [{ n: 0 }]
    }
    const migrate = vi.fn<() => Promise<void>>().mockRejectedValue(failure)

    await expect(
      migrateRaceSafely({ query, migrationsTable: "__drizzle_migrations_auth", migrate })
    ).rejects.toBe(failure)
    expect(migrate).toHaveBeenCalledTimes(1)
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

describe("migration metadata reads", () => {
  it("retries a busy database while counting applied migrations", async () => {
    const busy = sqliteError("database is locked", "SQLITE_BUSY")
    const query = vi
      .fn<MigrationQuery>()
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce([{ found: 1 }])
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce([{ n: 3 }])

    await expect(appliedMigrationCount(query, "__drizzle_migrations_auth")).resolves.toBe(3)
    expect(query).toHaveBeenCalledTimes(4)
  })

  it("migrates after a busy initial count", async () => {
    const busy = sqliteError("database is locked", "SQLITE_BUSY")
    const counts = countingQuery([0])
    const query = vi.fn<MigrationQuery>().mockRejectedValueOnce(busy).mockImplementation(counts)
    const migrate = vi.fn<() => Promise<string>>().mockResolvedValue("done")

    await expect(
      migrateRaceSafely({ query, migrationsTable: "__drizzle_migrations_app", migrate })
    ).resolves.toBe("done")
    expect(migrate).toHaveBeenCalledTimes(1)
  })
})

const schemaQuery = (tables: Record<string, number>): MigrationQuery => async (sql) => {
  const exists = /name = '([A-Za-z0-9_]+)'/.exec(sql)
  if (exists) return exists[1] && exists[1] in tables ? [{ found: 1 }] : []
  const counted = /from "([A-Za-z0-9_]+)"/.exec(sql)
  return [{ n: (counted?.[1] && tables[counted[1]]) ?? 0 }]
}

describe("assertNotLegacyControlPlane", () => {
  it("refuses a pre-consolidation database whose package migration table is empty", async () => {
    await expect(
      assertNotLegacyControlPlane(
        schemaQuery({
          __drizzle_migrations: 2,
          __drizzle_migrations_app: 0,
          user_settings: 0,
        })
      )
    ).rejects.toThrow(/predates consolidation.*"user_settings"/)
  })

  it("refuses legacy auth tables too, whichever package runs first", async () => {
    await expect(
      assertNotLegacyControlPlane(
        schemaQuery({
          __drizzle_migrations: 2,
          __drizzle_migrations_app: 1,
          user_settings: 0,
          users: 0,
        })
      )
    ).rejects.toThrow(/predates consolidation.*"users"/)
  })

  it("accepts a consolidated database that has applied package migrations", async () => {
    await expect(
      assertNotLegacyControlPlane(
        schemaQuery({
          __drizzle_migrations: 2,
          __drizzle_migrations_auth: 1,
          __drizzle_migrations_app: 1,
          users: 0,
          user_settings: 0,
        })
      )
    ).resolves.toBeUndefined()
  })
})

describe("migrateAuthClient on a pre-consolidation app.db", () => {
  it("refuses legacy settings tables before creating any auth tables", async () => {
    const sqlite = openSqlite(join(scratchDir(), "app.db"))
    sqlite.exec(
      `create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric);
       create table user_settings (id text primary key);`
    )
    const tables = () =>
      sqlite
        .prepare("select name from sqlite_master where type = 'table' order by name")
        .pluck()
        .all()

    await expect(migrateAuthClient(createBetterSqliteLibsqlClient(sqlite))).rejects.toThrow(
      /predates consolidation.*"user_settings"/
    )
    expect(tables()).toEqual(["__drizzle_migrations", "user_settings"])
    sqlite.close()
  })
})

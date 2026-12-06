import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { betterAuth } from "better-auth"
import { sql } from "drizzle-orm"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { buildAuthOptions } from "@knight-os/auth"
import {
  discardWorkspaceRecords,
  getWorkspaceMembership,
} from "@knight-os/auth/data-access"
import {
  AUTH_MIGRATIONS_TABLE,
  createAuthDb,
  organizations,
  users,
} from "@knight-os/auth/db"
import { authMigrationsFolder, migrateAuthClient, migrateAuthDb } from "@knight-os/auth/db/migrate"
import { createWorkspaceForOwner } from "@knight-os/auth/services"
import {
  createBetterSqliteLibsqlClient,
  openSqlite,
  type LibsqlClient,
} from "@knight-os/auth/sqlite"
import {
  createTursoAppDbCoordinator,
  resetDefaultTursoAppDb,
} from "@knight-os/auth/turso"
import {
  DEFAULT_PREFERENCES,
  DEFAULT_WORKSPACE_GENERAL_SETTINGS,
} from "@knight-os/core/schemas"
import { makeRepos } from "#data-access/make-repos"
import {
  APP_MIGRATIONS_TABLE,
  connectLocalAppDb,
  createAppDbHandle,
  getAppDb,
  migrateLocalAppClient,
  type AppDB,
  type AppDbHandle,
} from "./connection"
import { createFakeTursoCloud } from "./test-turso-cloud"
import { createTestUser } from "./test-users"

const scratchDirs: string[] = []
const handles: AppDbHandle[] = []

const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "knight-os-app-db-"))
  scratchDirs.push(dir)
  return dir
}

const tableNames = async (db: AppDB) =>
  (
    await db.all<{ name: string }>(
      sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`
    )
  ).map((row) => row.name)

const appliedCount = async (db: AppDB, table: string) =>
  (await db.all<{ n: number }>(sql`select count(*) as n from ${sql.identifier(table)}`))[0]?.n

const AUTH_MIGRATION_COUNT = (
  JSON.parse(readFileSync(join(authMigrationsFolder, "meta", "_journal.json"), "utf8")) as {
    entries: unknown[]
  }
).entries.length

const CONTROL_PLANE_TABLES = [
  APP_MIGRATIONS_TABLE,
  AUTH_MIGRATIONS_TABLE,
  "accounts",
  "apikeys",
  "invitations",
  "members",
  "organizations",
  "sessions",
  "user_settings",
  "users",
  "verifications",
  "workspace_settings",
]

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
})

afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
})

describe("single local control-plane database", () => {
  it("keeps auth and app tables in APP_DATABASE_PATH under separate migration tables", async () => {
    const db = await getAppDb()

    expect(process.env.AUTH_DATABASE_PATH).toBeUndefined()
    expect(await tableNames(db)).toEqual(
      expect.arrayContaining(CONTROL_PLANE_TABLES)
    )
    expect(await tableNames(db)).not.toContain("__drizzle_migrations")
    expect(await appliedCount(db, AUTH_MIGRATIONS_TABLE)).toBeGreaterThan(0)
    expect(await appliedCount(db, APP_MIGRATIONS_TABLE)).toBeGreaterThan(0)
  })

  it("migrates a fresh file for both packages, idempotently", async () => {
    const path = join(scratchDir(), "app.db")
    await migrateAuthDb(path)
    await migrateAuthDb(path)
    const first = createAppDbHandle({ localPath: path })
    const second = createAppDbHandle({ localPath: path })
    handles.push(first, second)

    const db = await first.get()
    await second.get()

    expect(await tableNames(db)).toEqual(CONTROL_PLANE_TABLES)
    expect(await appliedCount(db, AUTH_MIGRATIONS_TABLE)).toBe(AUTH_MIGRATION_COUNT)
    expect(await appliedCount(db, APP_MIGRATIONS_TABLE)).toBe(1)
  })

  it("runs better-auth, settings and workspace discard on the one database", async () => {
    const owner = await createTestUser(`single-${crypto.randomUUID()}@example.test`)
    const slug = `single-${crypto.randomUUID().slice(0, 8)}`
    const workspace = await createWorkspaceForOwner({
      name: "Single",
      slug,
      ownerId: owner.id,
    })
    const db = await getAppDb()
    const repos = makeRepos(db, { user: owner })

    await repos.workspaceSettings.saveGeneral(workspace.id, {
      ...DEFAULT_WORKSPACE_GENERAL_SETTINGS,
      timezone: "Australia/Brisbane",
    })
    await repos.userSettings.save({ ...DEFAULT_PREFERENCES })

    expect((await repos.workspaceSettings.byWorkspaceId(workspace.id))?.general.timezone).toBe(
      "Australia/Brisbane"
    )
    expect(await repos.userSettings.get()).toEqual(DEFAULT_PREFERENCES)
    expect((await getWorkspaceMembership(owner.id, slug))?.role).toBe("owner")

    await discardWorkspaceRecords(workspace.id)

    expect(await getWorkspaceMembership(owner.id, slug)).toBeNull()
    expect(
      await db.all(sql`select id from organizations where id = ${workspace.id}`)
    ).toEqual([])
    expect(
      await db.all(sql`select id from members where organization_id = ${workspace.id}`)
    ).toEqual([])
  })
})

describe("pre-consolidation control-plane databases", () => {
  const legacyFile = (packageTable: string) => {
    const path = join(scratchDir(), "legacy.db")
    const sqlite = openSqlite(path)
    sqlite.exec(
      `create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric);
       create table ${packageTable} (id text primary key);`
    )
    sqlite.close()
    return path
  }

  it("refuses to migrate auth tables tracked in __drizzle_migrations", async () => {
    await expect(migrateAuthDb(legacyFile("users"))).rejects.toThrow(
      /predates consolidation.*__drizzle_migrations_auth \/ __drizzle_migrations_app.*Delete the legacy data\/auth\.db and data\/app\.db/
    )
  })

  it("refuses to migrate settings tables tracked in __drizzle_migrations", async () => {
    await expect(connectLocalAppDb(legacyFile("user_settings"))).rejects.toThrow(
      /predates consolidation.*"user_settings".*Delete the legacy data\/auth\.db and data\/app\.db/
    )
  })
})

describe("concurrent migrations", () => {
  it("migrates a fresh file from independent connections racing each other", async () => {
    const path = join(scratchDir(), "race.db")
    const left = createBetterSqliteLibsqlClient(openSqlite(path))
    const right = createBetterSqliteLibsqlClient(openSqlite(path))
    try {
      await Promise.all([migrateAuthClient(left), migrateAuthClient(right)])
      await Promise.all([migrateLocalAppClient(left), migrateLocalAppClient(right)])

      for (const [table, count] of [
        [AUTH_MIGRATIONS_TABLE, AUTH_MIGRATION_COUNT],
        [APP_MIGRATIONS_TABLE, 1],
      ] as const) {
        const { rows } = await left.execute(`select count(*) as n from ${table}`)
        expect(rows[0]?.n).toBe(count)
      }
    } finally {
      left.close()
      right.close()
    }
  })
})

describe("production without Turso", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetDefaultTursoAppDb()
  })

  it("refuses to open a local control-plane database", async () => {
    vi.stubEnv("NODE_ENV", "production")
    resetDefaultTursoAppDb()
    const appHandle = createAppDbHandle()
    handles.push(appHandle)
    const authDb = createAuthDb()

    await expect(appHandle.get()).rejects.toThrow(
      "production needs TURSO_ORGANIZATION and TURSO_API_TOKEN"
    )
    await expect(authDb.$client.execute("select 1")).rejects.toThrow(
      "production needs TURSO_ORGANIZATION and TURSO_API_TOKEN"
    )
  })
})

const deferred = () => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const notWithin = async <T>(ms: number, promise: Promise<T>) =>
  Promise.race([promise, sleep(ms).then(() => "blocked" as const)])

describe("Turso Cloud control-plane database", () => {
  const setup = (ttlSeconds?: number) => {
    const cloud = createFakeTursoCloud()
    if (ttlSeconds !== undefined) cloud.settings.groupTokenTtlSeconds = ttlSeconds
    const control = {
      failGroupTokens: false,
      holdGroupTokens: null as Promise<void> | null,
      groupTokenAttempts: 0,
    }
    const dir = scratchDir()
    const fileFor = (url: string) => join(dir, `${new URL(url).hostname}.db`)
    const coordinator = createTursoAppDbCoordinator({
      platform: {
        ensureDatabase: cloud.platform.ensureDatabase,
        createGroupToken: async (group) => {
          control.groupTokenAttempts += 1
          if (control.holdGroupTokens) await control.holdGroupTokens
          if (control.failGroupTokens) throw new Error("Turso Platform API is unavailable")
          return cloud.platform.createGroupToken(group)
        },
      },
      group: "bios",
      dbPrefix: "test",
    })
    const authClients: Array<{ url: string; authToken: string }> = []
    const authQueries: string[] = []
    const authCloses: string[] = []
    const appConnects: Array<{ url: string; authToken: string; runMigrations: boolean }> = []
    const appCloses: number[] = []
    const authDb = createAuthDb({
      turso: coordinator,
      createCloudClient: (target) => {
        authClients.push(target)
        const client = createBetterSqliteLibsqlClient(openSqlite(fileFor(target.url)))
        const tracked: LibsqlClient = {
          ...client,
          execute: (statement: Parameters<LibsqlClient["execute"]>[0], args?: never) => {
            authQueries.push(target.authToken)
            return typeof statement === "string"
              ? client.execute(statement, args)
              : client.execute(statement)
          },
          close: () => {
            authCloses.push(target.authToken)
            client.close()
          },
        }
        return tracked
      },
    })
    const appDb = createAppDbHandle({
      turso: coordinator,
      connect: async (target) => {
        const index = appConnects.push(target) - 1
        const connection = await connectLocalAppDb(fileFor(target.url), {
          runMigrations: target.runMigrations,
        })
        return {
          db: connection.db,
          close: async () => {
            appCloses.push(index)
            await connection.close()
          },
        }
      },
    })
    handles.push(appDb)
    const lastAuthToken = async () => {
      await authDb.select().from(users)
      return authQueries.at(-1)
    }
    return {
      cloud,
      control,
      coordinator,
      authDb,
      appDb,
      authClients,
      authCloses,
      appConnects,
      appCloses,
      fileFor,
      lastAuthToken,
    }
  }

  it("provisions <prefix>app once and shares one group token across auth and app", async () => {
    const { cloud, coordinator, authDb, appDb, authClients, appConnects } = setup()

    const [, db] = await Promise.all([authDb.select().from(users), appDb.get()])
    await authDb.select().from(users)
    await appDb.get()

    expect(coordinator.dbName).toBe("test-app")
    expect(cloud.calls.ensureDatabase).toEqual([
      { name: "test-app", group: "bios", useTursoDb: false },
    ])
    expect(cloud.calls.groupTokens).toEqual(["bios"])
    const target = { url: "https://test-app-fake-org.aws-test.turso.io", authToken: "group-token-1" }
    expect(authClients).toEqual([target])
    expect(appConnects).toEqual([{ ...target, runMigrations: true }])
    expect(await tableNames(db)).toEqual(CONTROL_PLANE_TABLES)
  })

  it("migrates both packages into the same database and serves better-auth and settings", async () => {
    const { authDb, appDb, fileFor } = setup()
    const auth = betterAuth(buildAuthOptions(authDb))

    const { user } = await auth.api.createUser({
      body: { name: "Cloud", email: "cloud@example.test", password: "correct-horse-battery-staple" },
    })
    const organization = await auth.api.createOrganization({
      body: { name: "Cloud", slug: "cloud", userId: user.id },
    })
    if (!organization) throw new Error("expected an organization")
    const db = await appDb.get()
    const owner = (await authDb.select().from(users)).find((row) => row.id === user.id)
    if (!owner) throw new Error("expected the owner row")
    await makeRepos(db, { user: owner }).workspaceSettings.saveGeneral(
      organization.id,
      DEFAULT_WORKSPACE_GENERAL_SETTINGS
    )

    const sqlite = openSqlite(fileFor("https://test-app-fake-org.aws-test.turso.io"))
    try {
      const names = sqlite
        .prepare(
          "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name"
        )
        .pluck()
        .all()
      expect(names).toEqual(CONTROL_PLANE_TABLES)
      expect(sqlite.prepare("select count(*) from users").pluck().get()).toBe(1)
      expect(
        sqlite.prepare("select workspace_id from workspace_settings").pluck().all()
      ).toEqual([organization.id])
    } finally {
      sqlite.close()
    }
    expect(
      (await authDb.select().from(organizations)).map((row) => row.slug)
    ).toEqual(["cloud"])
  })

  it("keeps serving both handles while a slow refresh runs, then switches to the fresh token", async () => {
    const { cloud, control, authDb, appDb, authClients, appConnects, lastAuthToken } =
      setup(1800)
    const db = await appDb.get()
    expect(await lastAuthToken()).toBe("group-token-2")

    const hold = deferred()
    control.holdGroupTokens = hold.promise
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400

    expect(await notWithin(200, appDb.get())).toBe(db)
    expect(await notWithin(200, lastAuthToken())).toBe("group-token-2")
    expect(await notWithin(200, appDb.get())).toBe(db)
    expect(control.groupTokenAttempts).toBe(3)

    control.holdGroupTokens = null
    hold.resolve()
    await vi.waitFor(() => {
      expect(appConnects).toHaveLength(2)
      expect(authClients).toHaveLength(2)
    })

    const refreshed = await appDb.get()
    expect(refreshed).not.toBe(db)
    expect(await lastAuthToken()).toBe("group-token-3")
    expect(appConnects.map((target) => [target.authToken, target.runMigrations])).toEqual([
      ["group-token-1", true],
      ["group-token-3", false],
    ])
    expect(authClients.map((target) => target.authToken)).toEqual([
      "group-token-2",
      "group-token-3",
    ])
    expect(cloud.calls.groupTokens).toHaveLength(3)
    expect(cloud.calls.ensureDatabase).toHaveLength(1)
  })

  it("backs off after a failed refresh instead of calling the Platform API on every query", async () => {
    const { control, appDb, appConnects, lastAuthToken } = setup(1800)
    const db = await appDb.get()
    await lastAuthToken()
    expect(control.groupTokenAttempts).toBe(2)
    control.failGroupTokens = true

    expect(await appDb.get()).toBe(db)
    await vi.waitFor(() => expect(control.groupTokenAttempts).toBe(3))
    await sleep(10)
    expect(await lastAuthToken()).toBe("group-token-2")
    await vi.waitFor(() => expect(control.groupTokenAttempts).toBe(4))
    await sleep(10)

    for (let query = 0; query < 5; query += 1) {
      expect(await appDb.get()).toBe(db)
      expect(await lastAuthToken()).toBe("group-token-2")
    }
    await sleep(20)
    expect(control.groupTokenAttempts).toBe(4)
    expect(appConnects).toHaveLength(1)
  })

  it("replays the refresh failure during backoff once the token has expired", async () => {
    const { control, appDb } = setup(0)
    await appDb.get()
    expect(control.groupTokenAttempts).toBe(1)
    control.failGroupTokens = true

    await expect(appDb.get()).rejects.toThrow("Turso Platform API is unavailable")
    for (let query = 0; query < 5; query += 1) {
      await expect(appDb.get()).rejects.toThrow("Turso Platform API is unavailable")
    }

    expect(control.groupTokenAttempts).toBe(2)
  })

  it("opens afresh after close() mid-open and closes the superseded connection", async () => {
    const { control, authDb, appDb, appConnects, appCloses, authClients, authCloses } = setup()
    const hold = deferred()
    control.holdGroupTokens = hold.promise

    const doomedApp = appDb.get()
    const doomedAuth = authDb.$client.execute("select 1")
    const closingApp = appDb.close()
    authDb.$client.close()
    const nextApp = appDb.get()
    const nextAuth = authDb.$client.execute("select 1 as one")
    control.holdGroupTokens = null
    hold.resolve()
    await closingApp

    expect(appCloses).toEqual([0])
    await expect(doomedApp).rejects.toThrow("closed while opening")
    await expect(doomedAuth).rejects.toThrow("closed while opening")
    expect(await tableNames(await nextApp)).toEqual(CONTROL_PLANE_TABLES)
    expect((await nextAuth).rows[0]?.one).toBe(1)
    await vi.waitFor(() => {
      expect(appCloses).toEqual([0])
      expect(authCloses).toHaveLength(1)
    })
    expect(appConnects).toHaveLength(2)
    expect(authClients).toHaveLength(2)
  })
  it("waits in close() until a superseded open has closed its connection", async () => {
    const { coordinator, fileFor } = setup()
    const connectGate = deferred()
    const closeGate = deferred()
    const events: string[] = []
    const handle = createAppDbHandle({
      turso: coordinator,
      connect: async (target) => {
        await connectGate.promise
        const connection = await connectLocalAppDb(fileFor(target.url), {
          runMigrations: target.runMigrations,
        })
        return {
          db: connection.db,
          close: async () => {
            events.push("close started")
            await closeGate.promise
            await connection.close()
            events.push("closed")
          },
        }
      },
    })

    const doomed = handle.get()
    const closing = handle.close().then(() => {
      events.push("close resolved")
    })
    connectGate.resolve()

    await expect(doomed).rejects.toThrow("closed while opening")
    await vi.waitFor(() => expect(events).toEqual(["close started"]))
    expect(await notWithin(50, closing)).toBe("blocked")
    closeGate.resolve()
    await closing
    expect(events).toEqual(["close started", "closed", "close resolved"])
  })
})

describe("transactions across handles on one local file", () => {
  it("refuses a cold handle inside a transaction instead of joining its blocked open", async () => {
    const path = join(scratchDir(), "app.db")
    const authDb = createAuthDb({ localPath: path })
    const appHandle = createAppDbHandle({ localPath: path })
    handles.push(appHandle)
    await authDb.select().from(users)
    const entered = deferred()
    const proceed = deferred()

    const transaction = authDb.transaction(async () => {
      entered.resolve()
      await proceed.promise
      return appHandle.get().then(
        () => null,
        (error: unknown) => error
      )
    })
    await entered.promise
    const independent = appHandle.get()
    expect(await notWithin(50, independent)).toBe("blocked")
    proceed.resolve()

    const inner = await notWithin(2000, transaction)
    expect(inner).toBeInstanceOf(Error)
    expect((inner as Error).message).toBe(
      "Cannot use the outer database client inside an active transaction; use the transaction handle instead"
    )
    expect(await tableNames(await independent)).toEqual(CONTROL_PLANE_TABLES)
    authDb.$client.close()
  })
})

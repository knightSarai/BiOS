import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
import { migrateAuthDb } from "@knight-os/auth/db/migrate"
import { createWorkspaceForOwner } from "@knight-os/auth/services"
import {
  createBetterSqliteLibsqlClient,
  openSqlite,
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

const CONTROL_PLANE_TABLES = [
  APP_MIGRATIONS_TABLE,
  AUTH_MIGRATIONS_TABLE,
  "accounts",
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
    expect(await appliedCount(db, AUTH_MIGRATIONS_TABLE)).toBe(1)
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

describe("Turso Cloud control-plane database", () => {
  const setup = (ttlSeconds?: number) => {
    const cloud = createFakeTursoCloud()
    if (ttlSeconds !== undefined) cloud.settings.groupTokenTtlSeconds = ttlSeconds
    const failures = { groupTokens: false }
    const dir = scratchDir()
    const fileFor = (url: string) => join(dir, `${new URL(url).hostname}.db`)
    const coordinator = createTursoAppDbCoordinator({
      platform: {
        ensureDatabase: cloud.platform.ensureDatabase,
        createGroupToken: async (group) => {
          if (failures.groupTokens) throw new Error("Turso Platform API is unavailable")
          return cloud.platform.createGroupToken(group)
        },
      },
      group: "bios",
      dbPrefix: "test",
    })
    const authClients: Array<{ url: string; authToken: string }> = []
    const appConnects: Array<{ url: string; authToken: string; runMigrations: boolean }> = []
    const authDb = createAuthDb({
      turso: coordinator,
      createCloudClient: (target) => {
        authClients.push(target)
        return createBetterSqliteLibsqlClient(openSqlite(fileFor(target.url)))
      },
    })
    const appDb = createAppDbHandle({
      turso: coordinator,
      connect: async (target) => {
        appConnects.push(target)
        return connectLocalAppDb(fileFor(target.url), {
          runMigrations: target.runMigrations,
        })
      },
    })
    handles.push(appDb)
    return { cloud, failures, coordinator, authDb, appDb, authClients, appConnects, fileFor }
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

  it("reconnects both handles with a fresh group token before the old one expires", async () => {
    const { cloud, authDb, appDb, authClients, appConnects } = setup(1800)

    await appDb.get()
    await authDb.select().from(users)
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    await appDb.get()
    await authDb.select().from(users)
    await appDb.get()
    await authDb.select().from(users)

    expect(cloud.calls.groupTokens).toHaveLength(3)
    expect(appConnects.map((target) => [target.authToken, target.runMigrations])).toEqual([
      ["group-token-1", true],
      ["group-token-3", false],
    ])
    expect(authClients.map((target) => target.authToken)).toEqual([
      "group-token-2",
      "group-token-3",
    ])
    expect(cloud.calls.ensureDatabase).toHaveLength(1)
  })

  it("keeps serving on a still-valid connection when a refresh fails", async () => {
    const { failures, appDb, appConnects } = setup(1800)

    const db = await appDb.get()
    failures.groupTokens = true

    expect(await appDb.get()).toBe(db)
    expect(appConnects).toHaveLength(1)
  })
})

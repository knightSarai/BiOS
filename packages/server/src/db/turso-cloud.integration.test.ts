import { randomBytes } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect as connectSync } from "@tursodatabase/sync"
import { betterAuth } from "better-auth"
import { and, eq, isNull, sql } from "drizzle-orm"
import { afterAll, describe, expect, it } from "vitest"
import { buildAuthOptions } from "@knight-os/auth"
import { discardWorkspaceRecords } from "@knight-os/auth/data-access"
import {
  AUTH_MIGRATIONS_TABLE,
  createAuthDb,
  members,
  organizations,
} from "@knight-os/auth/db"
import { isForeignKeyViolation } from "@knight-os/auth/sqlite"
import { createTursoAppDbCoordinator } from "@knight-os/auth/turso"
import { now, parseUtc, secondsBetween } from "@knight-os/core/datetime"
import {
  DEFAULT_PREFERENCES,
  DEFAULT_WORKSPACE_GENERAL_SETTINGS,
} from "@knight-os/core/schemas"
import {
  base64ToBytes,
  buildReplaceTitleUpdate,
  bytesToBase64,
  deriveContentFromUpdates,
} from "@knight-os/data/content"
import { makeRepos } from "@knight-os/data"
import { createDataCaller } from "@knight-os/data/router"
import { migrationsFolder } from "@knight-os/data/migrations-folder"
import {
  CURRENT_SCHEMA_VERSION,
  deletionKey,
  deletions,
  schemaVersion,
  timeEntries,
} from "@knight-os/data/schema"
import { makeRepos as makeAppRepos } from "#data-access/make-repos"
import { APP_MIGRATIONS_TABLE, createAppDbHandle } from "./connection"
import {
  createTursoPlatformClient,
  normalizeTursoDbPrefix,
  tursoAppDbNameFor,
  tursoDbNameFor,
} from "./turso-platform"
import {
  createWorkspaceRegistry,
  type TursoRegistryOptions,
  type WorkspaceRegistry,
} from "./workspace-registry"

// test-setup moves the Cloud credentials to TEST_TURSO_* so only this suite reaches Turso.
const cloudEnv = (key: string) => process.env[`TEST_${key}`] ?? process.env[key]

const organization = cloudEnv("TURSO_ORGANIZATION")
const apiToken = cloudEnv("TURSO_API_TOKEN")
const dbPrefix = cloudEnv("TURSO_DB_PREFIX")
const hasTursoCloud = Boolean(organization && apiToken)

const CLOUD_TIMEOUT = 120_000

describe.runIf(hasTursoCloud)("Turso Cloud driver contract & release gate", () => {
  const credentials = { organization: organization ?? "", apiToken: apiToken ?? "" }
  const turso: TursoRegistryOptions = {
    ...credentials,
    group: cloudEnv("TURSO_GROUP") || "default",
    useTursoDb: cloudEnv("TURSO_USE_TURSODB") === "true",
    dbPrefix,
  }
  const platform = createTursoPlatformClient(credentials)
  const workspaceId = `gate-${randomBytes(4).toString("hex")}`
  const workspace = "gate"
  const registries: WorkspaceRegistry[] = []
  const scratchDirs: string[] = []

  const newRegistry = () => {
    const registry = createWorkspaceRegistry({ turso })
    registries.push(registry)
    return registry
  }

  const callerOn = (registry: WorkspaceRegistry) =>
    createDataCaller({
      resolveWorkspace: async (slug) => {
        const { db, withTransaction } = await registry.ensure(workspaceId)
        return { id: workspaceId, slug, db, withTransaction }
      },
    })

  const primary = newRegistry()
  const primaryCaller = callerOn(primary)

  afterAll(async () => {
    try {
      await Promise.allSettled(registries.map((registry) => registry.closeAll()))
    } finally {
      await platform.deleteDatabase(tursoDbNameFor(workspaceId, dbPrefix))
      for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
    }
  }, CLOUD_TIMEOUT)

  const newArea = (name: string) =>
    primaryCaller.areas.create({
      workspace,
      name,
      key: name.slice(0, 3).toUpperCase(),
      color: "chart-1",
    })

  it(
    "provisions the database and re-runs the migrator idempotently from a second registry",
    async () => {
      const migrationCount = readdirSync(migrationsFolder, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory()
      ).length

      const first = await primary.ensure(workspaceId)
      const second = await newRegistry().ensure(workspaceId)

      for (const { db } of [first, second]) {
        const applied = await db.all<{ count: number }>(
          sql`select count(*) as count from __drizzle_migrations`
        )
        expect(applied[0]?.count).toBe(migrationCount)
        expect(await db.select().from(schemaVersion)).toEqual([
          { version: CURRENT_SCHEMA_VERSION, updatedAt: expect.any(String) },
        ])
      }
    },
    CLOUD_TIMEOUT
  )

  describe("driver contracts over @tursodatabase/serverless", () => {
    const marker = (id: string) => ({
      ownerKey: deletionKey("folder", id),
      workspaceId,
      deletedAt: parseUtc(now()),
    })

    const markerKeys = async (ids: readonly string[]) => {
      const { db } = await primary.ensure(workspaceId)
      const rows = await db.select({ key: deletions.ownerKey }).from(deletions)
      const wanted = new Set(ids.map((id) => deletionKey("folder", id)))
      return rows.map((row) => row.key).filter((key) => wanted.has(key)).sort()
    }

    it(
      "rolls back every write when the transaction callback throws",
      async () => {
        const { withTransaction } = await primary.ensure(workspaceId)

        await expect(
          withTransaction(async (tx) => {
            await tx.insert(deletions).values(marker("rolled-back"))
            throw new Error("boom")
          })
        ).rejects.toThrow("boom")

        expect(await markerKeys(["rolled-back"])).toEqual([])
      },
      CLOUD_TIMEOUT
    )

    it(
      "rolls back only the failed savepoint inside an outer transaction",
      async () => {
        const { withTransaction } = await primary.ensure(workspaceId)

        await withTransaction(async (tx) => {
          await tx.insert(deletions).values(marker("outer"))
          await expect(
            tx.transaction(async (inner) => {
              await inner.insert(deletions).values(marker("inner"))
              throw new Error("inner failed")
            })
          ).rejects.toThrow("inner failed")
          await tx.transaction(async (inner) => {
            await inner.insert(deletions).values(marker("second"))
          })
        })

        expect(await markerKeys(["outer", "inner", "second"])).toEqual([
          deletionKey("folder", "outer"),
          deletionKey("folder", "second"),
        ])
      },
      CLOUD_TIMEOUT
    )

    it(
      "round-trips a Yjs V2 BLOB and ignores a re-sent content batch",
      async () => {
        const owner = { kind: "document" as const, id: "gate-doc" }
        const update = buildReplaceTitleUpdate([], "Gate notes")
        const batch = { workspace, id: "gate-batch-1", owner, update: bytesToBase64(update) }
        await primaryCaller.documents.create({ workspace, id: owner.id })

        const first = await primaryCaller.content.append(batch)
        const again = await primaryCaller.content.append(batch)

        expect(first).toMatchObject({
          inserted: true,
          derived: { title: "Gate notes" },
          derivedChanged: true,
        })
        expect(again).toMatchObject({ inserted: false, head: first.head })
        const { db } = await primary.ensure(workspaceId)
        const stored = await makeRepos(db, workspaceId).contentUpdates.list(owner)
        expect(stored.map((row) => row.id)).toEqual(["gate-batch-1"])
        expect(stored[0]?.update).toEqual(update)

        const loaded = await primaryCaller.content.load({ workspace, owner })
        if (loaded.unchanged) throw new Error("expected content")
        expect(deriveContentFromUpdates([base64ToBytes(loaded.update)]).derived?.title).toBe(
          "Gate notes"
        )
      },
      CLOUD_TIMEOUT
    )

    it(
      "returns inserted rows and skips duplicates with ON CONFLICT DO NOTHING",
      async () => {
        const { db } = await primary.ensure(workspaceId)
        const row = marker("conflict")

        const first = await db.insert(deletions).values(row).onConflictDoNothing().returning()
        const second = await db
          .insert(deletions)
          .values({ ...row, mergedInto: "elsewhere" })
          .onConflictDoNothing()
          .returning()

        expect(first).toEqual([{ ...row, mergedInto: null }])
        expect(second).toEqual([])
      },
      CLOUD_TIMEOUT
    )

    it(
      "hides a deleted activity's subtree through the recursive CTE and restores it",
      async () => {
        const area = await newArea("Deletions")
        const base = { areaId: area.id, status: "todo" as const, origin: null }
        await primaryCaller.activities.createMany({
          workspace,
          activities: [
            { ...base, id: "gate-parent", title: "Parent" },
            { ...base, id: "gate-child", parentId: "gate-parent", title: "Child" },
            { ...base, id: "gate-grandchild", parentId: "gate-child", title: "Grandchild" },
          ],
        })
        const visibleIds = async () =>
          (await primaryCaller.activities.list({ workspace, areaId: area.id }))
            .map((activity) => activity.id)
            .sort()

        expect(await visibleIds()).toEqual(["gate-child", "gate-grandchild", "gate-parent"])
        await primaryCaller.activities.delete({ workspace, id: "gate-parent" })
        expect(await visibleIds()).toEqual([])
        await primaryCaller.activities.restore({ workspace, id: "gate-parent" })
        expect(await visibleIds()).toEqual(["gate-child", "gate-grandchild", "gate-parent"])
      },
      CLOUD_TIMEOUT
    )
  })

  it(
    "mints sync credentials that @tursodatabase/sync can pull with",
    async () => {
      const minted = await primary.mintSyncCredentials(workspaceId)

      expect(minted.url.startsWith("libsql://")).toBe(true)
      expect(minted.authToken.length).toBeGreaterThan(0)
      expect(secondsBetween(parseUtc(now()), minted.expiresAt)).toBeGreaterThan(0)

      const dir = mkdtempSync(join(tmpdir(), "knight-os-sync-"))
      scratchDirs.push(dir)
      const replica = await connectSync({
        path: join(dir, "replica.db"),
        url: minted.url,
        authToken: minted.authToken,
      })
      try {
        await replica.pull()
        const area = await newArea("Synced")

        await replica.pull()
        const row = await replica.get("select id, name from areas where id = ?", area.id)
        expect(row).toEqual({ id: area.id, name: "Synced" })
      } finally {
        await replica.close()
      }
    },
    CLOUD_TIMEOUT
  )

  describe("release gate across independent connections", () => {
    it(
      "creates activities concurrently with unique sequential numbers",
      async () => {
        const area = await newArea("Gate")
        const left = callerOn(newRegistry())
        const right = callerOn(newRegistry())
        const create = (caller: typeof left, title: string) =>
          caller.activities.createMany({
            workspace,
            activities: [{ areaId: area.id, status: "todo", origin: null, title }],
          })

        const results = await Promise.allSettled([
          create(left, "Left 1"),
          create(right, "Right 1"),
          create(left, "Left 2"),
          create(right, "Right 2"),
          create(left, "Left 3"),
          create(right, "Right 3"),
        ])

        expect(results.filter((result) => result.status === "rejected")).toEqual([])
        const numbers = (await primaryCaller.activities.list({ workspace, areaId: area.id }))
          .map((activity) => activity.number)
          .sort((a, b) => a - b)
        expect(numbers).toEqual([1, 2, 3, 4, 5, 6])
      },
      CLOUD_TIMEOUT
    )

    it(
      "starts timers concurrently and leaves exactly one running",
      async () => {
        const area = await newArea("Timers")
        const timer = { mode: "down" as const, seconds: 600, sound: "none" as const }
        const base = { areaId: area.id, status: "todo" as const, origin: null, timer }
        await primaryCaller.activities.createMany({
          workspace,
          activities: [
            { ...base, id: "gate-timer-a", title: "Timer A" },
            { ...base, id: "gate-timer-b", title: "Timer B" },
          ],
        })
        const left = callerOn(newRegistry())
        const right = callerOn(newRegistry())

        const results = await Promise.allSettled([
          left.routines.act({ workspace, activityId: "gate-timer-a", action: { kind: "play" } }),
          right.routines.act({ workspace, activityId: "gate-timer-b", action: { kind: "play" } }),
        ])

        expect(results.filter((result) => result.status === "rejected")).toEqual([])
        const { db } = await primary.ensure(workspaceId)
        const open = await db
          .select({ activityId: timeEntries.activityId })
          .from(timeEntries)
          .where(and(eq(timeEntries.workspaceId, workspaceId), isNull(timeEntries.endedAt)))
        expect(open).toHaveLength(1)
        const playing = await primaryCaller.routines.playingRoutineId({ workspace })
        expect(playing).toBe(open[0]?.activityId)
        expect(await primaryCaller.routines.active({ workspace })).not.toBeNull()
      },
      CLOUD_TIMEOUT
    )
  })
})

const MAX_DB_PREFIX_LENGTH = 32
const GATE_SUFFIX_LENGTH = "gate-".length + 8 + "-".length

// Truncates the configured prefix so `<base>-gate-<hex>-` always fits Turso's 32-character
// prefix limit and never ends the base on a hyphen.
const gatePrefixFor = (base: string | undefined) => {
  const room = MAX_DB_PREFIX_LENGTH - GATE_SUFFIX_LENGTH - "-".length
  const trimmed = normalizeTursoDbPrefix(base)
    .replace(/-+$/, "")
    .slice(0, room)
    .replace(/-+$/, "")
  return `${trimmed ? `${trimmed}-` : ""}gate-${randomBytes(4).toString("hex")}-`
}

const createControlPlaneGate = () => {
  const credentials = { organization: organization ?? "", apiToken: apiToken ?? "" }
  const gatePrefix = gatePrefixFor(dbPrefix)
  const coordinator = createTursoAppDbCoordinator({
    ...credentials,
    group: cloudEnv("TURSO_GROUP") || "default",
    useTursoDb: cloudEnv("TURSO_USE_TURSODB") === "true",
    dbPrefix: gatePrefix,
  })
  const authDb = createAuthDb({ turso: coordinator })
  return {
    platform: createTursoPlatformClient(credentials),
    gatePrefix,
    coordinator,
    authDb,
    appDb: createAppDbHandle({ turso: coordinator }),
    auth: betterAuth(buildAuthOptions(authDb)),
  }
}

// A throwaway prefix (e.g. dev-gate-1a2b3c4d-app) so the suite never touches the real
// <prefix>app control-plane database. Nothing is built unless Cloud credentials are set.
describe("Turso Cloud control-plane gate prefix", () => {
  it("keeps the gate prefix within Turso's limits for any configured prefix", () => {
    for (const base of [
      undefined,
      "dev",
      "dev-",
      "a".repeat(18),
      "b".repeat(31),
      "ab-".repeat(10),
    ]) {
      const prefix = gatePrefixFor(base)
      expect(prefix.length).toBeLessThanOrEqual(MAX_DB_PREFIX_LENGTH)
      expect(normalizeTursoDbPrefix(prefix)).toBe(prefix)
    }
  })
})

describe.runIf(hasTursoCloud)("Turso Cloud single control-plane database", () => {
  const gate = hasTursoCloud ? createControlPlaneGate() : null
  const requireGate = () => {
    if (!gate) throw new Error("Turso Cloud is not configured")
    return gate
  }

  afterAll(async () => {
    const { authDb, appDb, platform, gatePrefix } = requireGate()
    try {
      authDb.$client.close()
      await appDb.close()
    } finally {
      await platform.deleteDatabase(tursoAppDbNameFor(gatePrefix))
    }
  }, CLOUD_TIMEOUT)

  it(
    "names the throwaway control-plane database after the gate prefix",
    () => {
      const { coordinator, gatePrefix } = requireGate()
      expect(coordinator.dbName).toBe(`${gatePrefix}app`)
      expect(coordinator.dbName).not.toBe(tursoAppDbNameFor(dbPrefix))
    }
  )

  it(
    "enforces foreign keys on the Cloud auth client",
    async () => {
      const { authDb } = requireGate()
      const { rows } = await authDb.$client.execute("PRAGMA foreign_keys")
      expect(Number(rows[0]?.[0])).toBe(1)

      const organizationId = `gate-fk-${randomBytes(4).toString("hex")}`
      await authDb.insert(organizations).values({
        id: organizationId,
        name: "Gate FK",
        slug: organizationId,
        createdAt: now(),
      })
      const orphan = await authDb
        .insert(members)
        .values({
          id: `${organizationId}-member`,
          organizationId,
          userId: "missing-user",
          role: "member",
          createdAt: now(),
        })
        .catch((error: unknown) => error)

      expect(isForeignKeyViolation(orphan)).toBe(true)

      const inTransaction = await authDb.transaction(async (tx) => {
        const [pragma] = await tx.all<Record<string, unknown>>("PRAGMA foreign_keys")
        const failure = await tx
          .insert(members)
          .values({
            id: `${organizationId}-tx-member`,
            organizationId,
            userId: "missing-user",
            role: "member",
            createdAt: now(),
          })
          .catch((error: unknown) => error)
        return { foreignKeys: Number(Object.values(pragma ?? {})[0]), failure }
      })
      expect(inTransaction.foreignKeys).toBe(1)
      expect(isForeignKeyViolation(inTransaction.failure)).toBe(true)

      await authDb.$client.execute({
        sql: "delete from organizations where id = ?",
        args: [organizationId],
      })
    },
    CLOUD_TIMEOUT
  )

  it(
    "serves better-auth, settings and workspace discard from the one Cloud database",
    async () => {
      const { auth, authDb, appDb } = requireGate()
      const { user } = await auth.api.createUser({
        body: {
          name: "Gate",
          email: `gate-${randomBytes(4).toString("hex")}@example.test`,
          password: "correct-horse-battery-staple",
        },
      })
      const organization = await auth.api.createOrganization({
        body: { name: "Gate", slug: `gate-${randomBytes(4).toString("hex")}`, userId: user.id },
      })
      if (!organization) throw new Error("expected an organization")

      const db = await appDb.get()
      const owner = (await authDb.query.users.findMany()).find((row) => row.id === user.id)
      if (!owner) throw new Error("expected the owner row")
      const repos = makeAppRepos(db, { user: owner })
      await repos.workspaceSettings.saveGeneral(organization.id, {
        ...DEFAULT_WORKSPACE_GENERAL_SETTINGS,
        timezone: "Australia/Brisbane",
      })
      await repos.userSettings.save(DEFAULT_PREFERENCES)

      expect(
        (await repos.workspaceSettings.byWorkspaceId(organization.id))?.general.timezone
      ).toBe("Australia/Brisbane")
      expect(await repos.userSettings.get()).toEqual(DEFAULT_PREFERENCES)
      expect(
        await db.all(sql`select id from organizations where id = ${organization.id}`)
      ).toEqual([{ id: organization.id }])

      await discardWorkspaceRecords(organization.id, authDb)

      expect(
        await db.all(sql`select id from organizations where id = ${organization.id}`)
      ).toEqual([])
      expect(
        await db.all(sql`select id from members where organization_id = ${organization.id}`)
      ).toEqual([])

      for (const table of [AUTH_MIGRATIONS_TABLE, APP_MIGRATIONS_TABLE]) {
        const [applied] = await db.all<{ count: number }>(
          sql`select count(*) as count from ${sql.identifier(table)}`
        )
        expect(applied?.count).toBeGreaterThan(0)
      }
      const legacy = await db.all(
        sql`select name from sqlite_master where type = 'table' and name = '__drizzle_migrations'`
      )
      expect(legacy).toEqual([])
    },
    CLOUD_TIMEOUT
  )
})

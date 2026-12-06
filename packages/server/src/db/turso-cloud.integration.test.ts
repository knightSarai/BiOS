import { randomBytes } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect as connectSync } from "@tursodatabase/sync"
import { and, eq, isNull, sql } from "drizzle-orm"
import { afterAll, describe, expect, it } from "vitest"
import { now, parseUtc, secondsBetween } from "@knight-os/core/datetime"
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
import {
  createTursoPlatformClient,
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
const hasTursoCloud = Boolean(organization && apiToken)

const CLOUD_TIMEOUT = 120_000

describe.runIf(hasTursoCloud)("Turso Cloud driver contract & release gate", () => {
  const credentials = { organization: organization ?? "", apiToken: apiToken ?? "" }
  const turso: TursoRegistryOptions = {
    ...credentials,
    group: cloudEnv("TURSO_GROUP") || "default",
    useTursoDb: cloudEnv("TURSO_USE_TURSODB") === "true",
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
      await platform.deleteDatabase(tursoDbNameFor(workspaceId))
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

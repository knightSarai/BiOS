import { readdirSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { asc, eq, max, sql } from "drizzle-orm"
import { blob, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { migrate } from "drizzle-orm/tursodatabase/migrator"
import * as Y from "yjs"
import { now, parseUtc } from "@knight-os/core/datetime"
import { deletionKey, deletions, schemaVersion } from "../schema"
import { CURRENT_SCHEMA_VERSION } from "../schema/helpers"
import { migrationsFolder } from "../migrations-folder"
import { openMigratedDb, tempDbPath } from "../test/local-db"
import { hasNoDeletedAncestor, isNotDeleted, MAX_TREE_DEPTH } from "./deletions-query"
import { ensureSchemaVersion } from "./schema-version"
import { NestedTransactionError } from "./transaction"
import type { DataDb } from "./types"

const notes = sqliteTable("contract_notes", {
  id: text("id").primaryKey().notNull(),
  body: text("body").notNull(),
})

const counters = sqliteTable("contract_counters", {
  n: integer("n").primaryKey().notNull(),
})

const docs = sqliteTable("contract_docs", {
  id: text("id").primaryKey().notNull(),
  state: blob("state", { mode: "buffer" }).notNull(),
})

const folders = sqliteTable("contract_folders", {
  id: text("id").primaryKey().notNull(),
  workspaceId: text("workspace_id").notNull(),
  parentId: text("parent_id"),
})

const createContractTables = async (db: DataDb) => {
  await db.run(sql`create table contract_notes (id text primary key not null, body text not null)`)
  await db.run(sql`create table contract_counters (n integer primary key not null)`)
  await db.run(sql`create table contract_docs (id text primary key not null, state blob not null)`)
  await db.run(sql`create table contract_folders (id text primary key not null, workspace_id text not null, parent_id text)`)
}

const opened: Array<{ close: () => Promise<void> | void }> = []

const open = async (path?: string) => {
  const handle = await openMigratedDb(path)
  opened.push(handle)
  return handle
}

const openWithTables = async () => {
  const handle = await open()
  await createContractTables(handle.db)
  return handle
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

describe("migrator", () => {
  it("is idempotent across repeated runs and reopened files", async () => {
    const path = tempDbPath()
    const first = await open(path)
    await migrate(first.db, { migrationsFolder })
    await ensureSchemaVersion(first.db)
    await first.close()

    const second = await open(path)
    await migrate(second.db, { migrationsFolder })

    const applied = await second.db.all<{ count: number }>(
      sql`select count(*) as count from __drizzle_migrations`
    )
    const versions = await second.db.select().from(schemaVersion)

    expect(applied[0]?.count).toBe(
      readdirSync(migrationsFolder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length
    )
    expect(versions).toEqual([
      { version: CURRENT_SCHEMA_VERSION, updatedAt: expect.any(String) },
    ])
  })
})

describe("transactions", () => {
  it("rolls back every write when the callback throws", async () => {
    const { db, withTransaction } = await openWithTables()

    await expect(
      withTransaction(async (tx) => {
        await tx.insert(notes).values({ id: "a", body: "kept?" })
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")

    expect(await db.select().from(notes)).toEqual([])
  })

  it("rolls back only the failed savepoint inside an outer transaction", async () => {
    const { db, withTransaction } = await openWithTables()

    await withTransaction(async (tx) => {
      await tx.insert(notes).values({ id: "outer", body: "stays" })
      await expect(
        tx.transaction(async (inner) => {
          await inner.insert(notes).values({ id: "inner", body: "goes" })
          throw new Error("inner failed")
        })
      ).rejects.toThrow("inner failed")
      await tx.transaction(async (inner) => {
        await inner.insert(notes).values({ id: "second", body: "stays too" })
      })
    })

    const rows = await db.select().from(notes).orderBy(asc(notes.id))
    expect(rows.map((row) => row.id)).toEqual(["outer", "second"])
  })

  it("serialises 20 concurrent read-modify-write transactions", async () => {
    const { db, withTransaction } = await openWithTables()

    await Promise.all(
      Array.from({ length: 20 }, () =>
        withTransaction(async (tx) => {
          const [row] = await tx.select({ top: max(counters.n) }).from(counters)
          await tx.insert(counters).values({ n: (row?.top ?? 0) + 1 })
        })
      )
    )

    const rows = await db.select().from(counters).orderBy(asc(counters.n))
    expect(rows.map((row) => row.n)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1)
    )
  })

  it("rejects a nested withTransaction on the same database instead of deadlocking", async () => {
    const { db, withTransaction } = await openWithTables()

    await withTransaction(async (tx) => {
      await tx.insert(notes).values({ id: "outer", body: "ok" })
      await expect(
        withTransaction(async (nested) => {
          await nested.insert(notes).values({ id: "nested", body: "never" })
        })
      ).rejects.toBeInstanceOf(NestedTransactionError)
    })

    await withTransaction(async (tx) => {
      await tx.insert(notes).values({ id: "after", body: "queue still moves" })
    })

    const rows = await db.select().from(notes).orderBy(asc(notes.id))
    expect(rows.map((row) => row.id)).toEqual(["after", "outer"])
  })

  it("keeps the queue moving after a failed transaction", async () => {
    const { db, withTransaction } = await openWithTables()

    const failed = withTransaction(async () => {
      throw new Error("first fails")
    })
    const next = withTransaction(async (tx) => {
      await tx.insert(notes).values({ id: "next", body: "runs" })
    })

    await expect(failed).rejects.toThrow("first fails")
    await next
    expect(await db.select().from(notes)).toEqual([{ id: "next", body: "runs" }])
  })
})

describe("values and statements", () => {
  it("round-trips a Yjs V2 update through a BLOB column", async () => {
    const { db } = await openWithTables()
    const source = new Y.Doc()
    source.getText("body").insert(0, "Hello from the server")
    const update = Y.encodeStateAsUpdateV2(source)

    await db.insert(docs).values({ id: "doc", state: Buffer.from(update) })
    const [row] = await db.select().from(docs).where(eq(docs.id, "doc"))

    const restored = new Y.Doc()
    Y.applyUpdateV2(restored, new Uint8Array(row!.state))
    expect(restored.getText("body").toString()).toBe("Hello from the server")
    expect(new Uint8Array(row!.state)).toEqual(update)
  })

  it("returns inserted rows with RETURNING", async () => {
    const { db } = await openWithTables()

    const rows = await db
      .insert(notes)
      .values([
        { id: "a", body: "first" },
        { id: "b", body: "second" },
      ])
      .returning({ id: notes.id })

    expect(rows).toEqual([{ id: "a" }, { id: "b" }])
  })

  it("skips duplicates with ON CONFLICT DO NOTHING", async () => {
    const { db } = await open()
    const marker = {
      ownerKey: deletionKey("area", "a1"),
      workspaceId: "ws",
      deletedAt: parseUtc(now()),
    }

    const first = await db.insert(deletions).values(marker).onConflictDoNothing().returning()
    const second = await db
      .insert(deletions)
      .values({ ...marker, mergedInto: "a2" })
      .onConflictDoNothing()
      .returning()

    expect(first).toHaveLength(1)
    expect(second).toEqual([])
    expect(await db.select().from(deletions)).toEqual([{ ...marker, mergedInto: null }])
  })
})

describe("deletion markers", () => {
  const activeFolderIds = async (db: DataDb, workspaceId = "ws") =>
    (
      await db
        .select({ id: folders.id })
        .from(folders)
        .where(
          hasNoDeletedAncestor({
            kind: "folder",
            table: folders,
            id: folders.id,
            parentId: folders.parentId,
            workspaceIdColumn: folders.workspaceId,
            workspaceId,
          })
        )
        .orderBy(asc(folders.id))
    ).map((row) => row.id)

  const markDeleted = (db: DataDb, id: string, workspaceId = "ws") =>
    db.insert(deletions).values({
      ownerKey: deletionKey("folder", id),
      workspaceId,
      deletedAt: parseUtc(now()),
    })

  const undo = (db: DataDb, id: string) =>
    db.delete(deletions).where(eq(deletions.ownerKey, deletionKey("folder", id)))

  it("hides a row whose own marker exists and shows it again on Undo", async () => {
    const { db } = await openWithTables()
    await db.insert(notes).values([
      { id: "n1", body: "one" },
      { id: "n2", body: "two" },
    ])
    await db.insert(deletions).values({
      ownerKey: deletionKey("document", "n1"),
      workspaceId: "ws",
      deletedAt: parseUtc(now()),
    })

    const active = (workspaceId = "ws") =>
      db
        .select({ id: notes.id })
        .from(notes)
        .where(isNotDeleted("document", notes.id, workspaceId))

    expect(await active("ws")).toEqual([{ id: "n2" }])
    expect(await active("other-ws")).toEqual([{ id: "n1" }, { id: "n2" }])
    await db.delete(deletions).where(eq(deletions.ownerKey, deletionKey("document", "n1")))
    expect(await active("ws")).toEqual([{ id: "n1" }, { id: "n2" }])
  })

  it("hides every descendant of a deleted folder and restores them on Undo", async () => {
    const { db } = await openWithTables()
    await db.insert(folders).values([
      { id: "root", workspaceId: "ws", parentId: null },
      { id: "child", workspaceId: "ws", parentId: "root" },
      { id: "grandchild", workspaceId: "ws", parentId: "child" },
      { id: "sibling", workspaceId: "ws", parentId: null },
    ])

    await markDeleted(db, "child")
    expect(await activeFolderIds(db)).toEqual(["root", "sibling"])

    await markDeleted(db, "root")
    expect(await activeFolderIds(db)).toEqual(["sibling"])

    await undo(db, "root")
    await undo(db, "child")
    expect(await activeFolderIds(db)).toEqual(["child", "grandchild", "root", "sibling"])
  })

  it("terminates on parent cycles and still honours markers inside them", async () => {
    const { db } = await openWithTables()
    await db.insert(folders).values([
      { id: "x", workspaceId: "ws", parentId: "y" },
      { id: "y", workspaceId: "ws", parentId: "x" },
      { id: "loner", workspaceId: "ws", parentId: "loner" },
      { id: "plain", workspaceId: "ws", parentId: null },
    ])

    expect(await activeFolderIds(db)).toEqual(["loner", "plain", "x", "y"])

    await markDeleted(db, "y")
    expect(await activeFolderIds(db)).toEqual(["loner", "plain"])
  })

  it("stops walking ancestors past the depth limit", async () => {
    const { db } = await openWithTables()
    const chain = Array.from({ length: MAX_TREE_DEPTH + 3 }, (_, index) => ({
      id: `f${String(index).padStart(3, "0")}`,
      workspaceId: "ws",
      parentId: index === 0 ? null : `f${String(index - 1).padStart(3, "0")}`,
    }))
    await db.insert(folders).values(chain)
    await markDeleted(db, "f000")

    const active = await activeFolderIds(db)
    expect(active).not.toContain(chain[MAX_TREE_DEPTH]!.id)
    expect(active).toContain(chain[MAX_TREE_DEPTH + 1]!.id)
  })
})

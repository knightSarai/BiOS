import { afterEach, describe, expect, it } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import { DEFAULT_AREA_ID } from "../domain/areas"
import { areas } from "../schema/areas"
import { deletionKey } from "../schema/helpers"
import { deletions } from "../schema/deletions"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  return { db: handle.db, caller }
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

const markDeleted = (
  db: Awaited<ReturnType<typeof setup>>["db"],
  id: string,
  workspaceId: string = WORKSPACES.mine
) =>
  db.insert(deletions).values({
    ownerKey: deletionKey("area", id),
    workspaceId,
    deletedAt: parseUtc(now()),
  })

describe("areas.ensureDefault", () => {
  it("creates the default area with a key derived from the workspace name", async () => {
    const { caller } = await setup()

    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: " Knight Life " })

    expect(area).toMatchObject({
      id: DEFAULT_AREA_ID,
      workspaceId: WORKSPACES.mine,
      key: "KNI",
      name: "Knight Life",
      color: "chart-1",
    })
  })

  it("falls back to GEN when the name has fewer than two letters", async () => {
    const { caller } = await setup()

    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: "7" })

    expect(area).toMatchObject({ key: "GEN", name: "7" })
  })

  it("names a blank workspace's default area General", async () => {
    const { caller } = await setup()

    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: "   " })

    expect(area).toMatchObject({ key: "GEN", name: "General" })
  })

  it("is idempotent across repeated and concurrent calls", async () => {
    const { caller } = await setup()

    const first = await caller.areas.ensureDefault({ ...mine, workspaceName: "Music" })
    const again = await Promise.all(
      Array.from({ length: 10 }, () =>
        caller.areas.ensureDefault({ ...mine, workspaceName: "Renamed" })
      )
    )

    expect(again.every((area) => area.id === first.id && area.name === "Music")).toBe(true)
    expect(await caller.areas.list(mine)).toEqual([first])
  })

  it("creates one default area when the first calls race", async () => {
    const { caller } = await setup()

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        caller.areas.ensureDefault({ ...mine, workspaceName: "Music" })
      )
    )

    expect(new Set(results.map((area) => area.createdAt)).size).toBe(1)
    expect(await caller.areas.list(mine)).toHaveLength(1)
  })

  it("revives a deleted default area instead of creating a new one", async () => {
    const { db, caller } = await setup()
    const original = await caller.areas.ensureDefault({ ...mine, workspaceName: "Music" })
    await markDeleted(db, DEFAULT_AREA_ID)
    expect(await caller.areas.list(mine)).toEqual([])

    const revived = await caller.areas.ensureDefault({ ...mine, workspaceName: "Other" })

    expect(revived).toEqual(original)
    expect(await caller.areas.list(mine)).toEqual([original])
    expect(await db.select().from(deletions)).toEqual([])
  })
})

describe("areas.create", () => {
  it("normalises a lowercase key with whitespace and trims the name", async () => {
    const { caller } = await setup()

    const area = await caller.areas.create({
      ...mine,
      name: "  Piano ",
      key: " pno ",
      color: "chart-2",
    })

    expect(area).toMatchObject({ key: "PNO", name: "Piano", color: "chart-2" })
    expect(await caller.areas.byId({ ...mine, id: area.id })).toEqual(area)
  })

  it("keeps a client-supplied id", async () => {
    const { caller } = await setup()

    const area = await caller.areas.create({
      ...mine,
      id: "client-area-1",
      name: "Work",
      key: "WRK",
      color: "#4f86b8",
    })

    expect(area.id).toBe("client-area-1")
    expect(await caller.areas.byId({ ...mine, id: "client-area-1" })).toEqual(area)
  })

  it("rejects an id that is already used", async () => {
    const { caller } = await setup()
    const input = { ...mine, id: "client-area-1", name: "Work", color: "chart-1" } as const
    await caller.areas.create({ ...input, key: "WRK" })

    await expect(caller.areas.create({ ...input, key: "JOB" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it.each(["W", "WORKING", "W1", "", "   "])("rejects the key %j", async (key) => {
    const { caller } = await setup()

    await expect(
      caller.areas.create({ ...mine, name: "Work", key, color: "chart-1" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "An area key is 2 to 5 letters." })
  })

  it("rejects an empty name", async () => {
    const { caller } = await setup()

    await expect(
      caller.areas.create({ ...mine, name: "   ", key: "WRK", color: "chart-1" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Give the area a name." })
  })

  it("rejects a key another active area uses", async () => {
    const { caller } = await setup()
    await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })

    await expect(
      caller.areas.create({ ...mine, name: "Wreck diving", key: "wrk", color: "chart-2" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "WRK is already used." })
  })

  it("allows the key of a deleted area", async () => {
    const { db, caller } = await setup()
    const old = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })
    await markDeleted(db, old.id)

    const fresh = await caller.areas.create({ ...mine, name: "Job", key: "WRK", color: "chart-2" })

    expect(fresh).toMatchObject({ key: "WRK", name: "Job" })
    expect(await caller.areas.list(mine)).toEqual([fresh])
  })

  it("allows the same key in another workspace", async () => {
    const { caller } = await setup()
    await caller.areas.create({ ...theirs, name: "Work", key: "WRK", color: "chart-1" })

    await expect(
      caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })
    ).resolves.toMatchObject({ workspaceId: WORKSPACES.mine, key: "WRK" })
  })
})

describe("areas.update", () => {
  it("updates the name and colour", async () => {
    const { caller } = await setup()
    const area = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })

    const renamed = await caller.areas.update({ ...mine, id: area.id, name: "  Job  " })
    const recoloured = await caller.areas.update({ ...mine, id: area.id, color: "#e07a5f" })

    expect(renamed).toEqual({ ...area, name: "Job" })
    expect(recoloured).toEqual({ ...area, name: "Job", color: "#e07a5f" })
    expect(await caller.areas.byId({ ...mine, id: area.id })).toEqual(recoloured)
  })

  it("returns the area unchanged when nothing is given", async () => {
    const { caller } = await setup()
    const area = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })

    expect(await caller.areas.update({ ...mine, id: area.id })).toEqual(area)
  })

  it("rejects an empty name", async () => {
    const { caller } = await setup()
    const area = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })

    await expect(
      caller.areas.update({ ...mine, id: area.id, name: "  " })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Give the area a name." })
    expect(await caller.areas.byId({ ...mine, id: area.id })).toEqual(area)
  })

  it("ignores another workspace's area", async () => {
    const { caller } = await setup()
    const area = await caller.areas.create({ ...theirs, name: "Work", key: "WRK", color: "chart-1" })

    expect(await caller.areas.update({ ...mine, id: area.id, name: "Mine now" })).toBeNull()
    expect(await caller.areas.byId({ ...theirs, id: area.id })).toEqual(area)
  })

  it("ignores a deleted area", async () => {
    const { db, caller } = await setup()
    const area = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })
    await markDeleted(db, area.id)

    expect(await caller.areas.update({ ...mine, id: area.id, name: "Job" })).toBeNull()
  })
})

describe("areas.list", () => {
  it("orders by creation time, then id", async () => {
    const { db, caller } = await setup()
    const createdAt = parseUtc("2026-12-01T00:00:00.000Z")
    const later = parseUtc("2026-12-02T00:00:00.000Z")
    await db.insert(areas).values([
      { id: "c", workspaceId: WORKSPACES.mine, key: "CCC", name: "C", color: "chart-1", createdAt: later },
      { id: "b", workspaceId: WORKSPACES.mine, key: "BBB", name: "B", color: "chart-1", createdAt },
      { id: "a", workspaceId: WORKSPACES.mine, key: "AAA", name: "A", color: "chart-1", createdAt },
    ])

    const rows = await caller.areas.list(mine)

    expect(rows.map((area) => area.id)).toEqual(["a", "b", "c"])
  })

  it("leaves out deleted areas", async () => {
    const { db, caller } = await setup()
    const kept = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })
    const gone = await caller.areas.create({ ...mine, name: "Home", key: "HOM", color: "chart-2" })
    await markDeleted(db, gone.id)

    expect(await caller.areas.list(mine)).toEqual([kept])
    expect(await caller.areas.byId({ ...mine, id: gone.id })).toBeNull()
  })

  it("only lists the workspace's own areas", async () => {
    const { db, caller } = await setup()
    const own = await caller.areas.create({ ...mine, name: "Work", key: "WRK", color: "chart-1" })
    const other = await caller.areas.create({ ...theirs, name: "Home", key: "HOM", color: "chart-2" })
    await markDeleted(db, own.id, WORKSPACES.theirs)

    expect(await caller.areas.list(mine)).toEqual([own])
    expect(await caller.areas.list(theirs)).toEqual([other])
    expect(await caller.areas.byId({ ...mine, id: other.id })).toBeNull()
  })
})

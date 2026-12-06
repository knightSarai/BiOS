import { afterEach, describe, expect, it } from "vitest"
import { parseUtc } from "@knight-os/core/datetime"
import { goals } from "../schema/goals"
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

describe("goals.create", () => {
  it("starts a new goal as One Day with no icon, description or target month", async () => {
    const { caller } = await setup()

    const goal = await caller.goals.create({ ...mine, title: "  Learn to swim " })

    expect(goal).toMatchObject({
      workspaceId: WORKSPACES.mine,
      title: "Learn to swim",
      status: "one-day",
      icon: null,
      description: null,
      targetMonth: null,
    })
    expect(goal.updatedAt).toBe(goal.createdAt)
    expect(await caller.goals.byId({ ...mine, id: goal.id })).toEqual(goal)
  })

  it("keeps a client-supplied id", async () => {
    const { caller } = await setup()

    const goal = await caller.goals.create({ ...mine, id: "client-goal-1", title: "Run a 10k" })

    expect(goal.id).toBe("client-goal-1")
    expect(await caller.goals.byId({ ...mine, id: "client-goal-1" })).toEqual(goal)
  })

  it("rejects an id that is already used, even by a deleted goal", async () => {
    const { caller } = await setup()
    await caller.goals.create({ ...mine, id: "client-goal-1", title: "Run a 10k" })
    await caller.goals.delete({ ...mine, id: "client-goal-1" })

    await expect(
      caller.goals.create({ ...mine, id: "client-goal-1", title: "Again" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })
})

describe("goal properties", () => {
  it("sets and clears an icon", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Fight in spring" })

    expect(await caller.goals.setIcon({ ...mine, id, icon: "🥊" })).toMatchObject({ icon: "🥊" })
    expect((await caller.goals.byId({ ...mine, id }))?.icon).toBe("🥊")

    await caller.goals.setIcon({ ...mine, id, icon: null })
    expect((await caller.goals.byId({ ...mine, id }))?.icon).toBeNull()
  })

  it("sets and clears a description", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Play Clair de Lune" })

    await caller.goals.setDescription({
      ...mine,
      id,
      description: "At the spring recital, without stopping.",
    })
    expect((await caller.goals.byId({ ...mine, id }))?.description).toBe(
      "At the spring recital, without stopping."
    )

    await caller.goals.setDescription({ ...mine, id, description: null })
    expect((await caller.goals.byId({ ...mine, id }))?.description).toBeNull()
  })

  it("sets and clears a target month", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Ship 1.0" })

    await caller.goals.setTargetMonth({ ...mine, id, targetMonth: "2027-03" })
    expect((await caller.goals.byId({ ...mine, id }))?.targetMonth).toBe("2027-03")

    await caller.goals.setTargetMonth({ ...mine, id, targetMonth: null })
    expect((await caller.goals.byId({ ...mine, id }))?.targetMonth).toBeNull()
  })

  it.each(["2027-13", "2027-3", "March 2027", ""])(
    "rejects the target month %j",
    async (targetMonth) => {
      const { caller } = await setup()
      const { id } = await caller.goals.create({ ...mine, title: "Ship 1.0" })

      await expect(
        caller.goals.setTargetMonth({ ...mine, id, targetMonth })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" })
      expect((await caller.goals.byId({ ...mine, id }))?.targetMonth).toBeNull()
    }
  )

  it("sets the status", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Run a 10k" })

    await caller.goals.setStatus({ ...mine, id, status: "achieved" })
    expect((await caller.goals.byId({ ...mine, id }))?.status).toBe("achieved")
  })

  it("rejects an unknown status", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Run a 10k" })

    await expect(
      caller.goals.setStatus({ ...mine, id, status: "in-progress" as "active" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("saves the title and moves updatedAt forward", async () => {
    const { caller } = await setup()
    const goal = await caller.goals.create({ ...mine, title: "Run a 10k" })

    const saved = await caller.goals.saveTitle({ ...mine, id: goal.id, title: "Run a half marathon" })

    expect(saved).toMatchObject({ title: "Run a half marathon", createdAt: goal.createdAt })
    expect(saved!.updatedAt >= goal.updatedAt).toBe(true)
  })

  it("never changes another workspace's goal", async () => {
    const { caller } = await setup()
    const goal = await caller.goals.create({ ...theirs, title: "Theirs" })
    const id = goal.id

    expect(await caller.goals.setIcon({ ...mine, id, icon: "🥊" })).toBeNull()
    expect(await caller.goals.setDescription({ ...mine, id, description: "Mine" })).toBeNull()
    expect(await caller.goals.setStatus({ ...mine, id, status: "dropped" })).toBeNull()
    expect(await caller.goals.setTargetMonth({ ...mine, id, targetMonth: "2027-01" })).toBeNull()
    expect(await caller.goals.saveTitle({ ...mine, id, title: "Mine" })).toBeNull()
    expect(await caller.goals.delete({ ...mine, id })).toBeNull()
    expect(await caller.goals.byId({ ...mine, id })).toBeNull()
    expect(await caller.goals.list(mine)).toEqual([])
    expect(await caller.goals.byId({ ...theirs, id })).toEqual(goal)
  })
})

describe("goals.delete and goals.restore", () => {
  it("hides a deleted goal and brings it back intact on restore", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Fight in spring" })
    await caller.goals.setIcon({ ...mine, id, icon: "🥊" })
    await caller.goals.setDescription({ ...mine, id, description: "Somewhere to sit." })
    await caller.goals.setStatus({ ...mine, id, status: "active" })
    const before = await caller.goals.setTargetMonth({ ...mine, id, targetMonth: "2027-04" })

    expect(await caller.goals.delete({ ...mine, id })).toEqual({ id })
    expect(await caller.goals.byId({ ...mine, id })).toBeNull()
    expect(await caller.goals.list(mine)).toEqual([])

    expect(await caller.goals.restore({ ...mine, id })).toBe(true)
    expect(await caller.goals.byId({ ...mine, id })).toEqual(before)
    expect(await caller.goals.list(mine)).toEqual([before])
  })

  it("ignores edits to a deleted goal", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Fight in spring" })
    await caller.goals.delete({ ...mine, id })

    expect(await caller.goals.setIcon({ ...mine, id, icon: "🥊" })).toBeNull()
  })

  it("returns null when deleting a goal that is already deleted", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Fight in spring" })
    await caller.goals.delete({ ...mine, id })

    expect(await caller.goals.delete({ ...mine, id })).toBeNull()
  })

  it("returns false when restoring an active goal", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...mine, title: "Fight in spring" })

    expect(await caller.goals.restore({ ...mine, id })).toBe(false)
  })

  it("returns false when restoring a goal that never existed", async () => {
    const { caller } = await setup()

    expect(await caller.goals.restore({ ...mine, id: "nope" })).toBe(false)
  })

  it("never restores another workspace's goal", async () => {
    const { caller } = await setup()
    const { id } = await caller.goals.create({ ...theirs, title: "Theirs" })
    await caller.goals.delete({ ...theirs, id })

    expect(await caller.goals.restore({ ...mine, id })).toBe(false)
    expect(await caller.goals.byId({ ...theirs, id })).toBeNull()
  })
})

describe("goals.list", () => {
  it("orders by most recently updated, then id descending", async () => {
    const { db, caller } = await setup()
    const older = parseUtc("2026-12-01T00:00:00.000Z")
    const newer = parseUtc("2026-12-02T00:00:00.000Z")
    const row = (id: string, updatedAt: typeof older) => ({
      id,
      workspaceId: WORKSPACES.mine,
      title: id,
      status: "one-day" as const,
      createdAt: older,
      updatedAt,
    })
    await db.insert(goals).values([row("a", older), row("b", older), row("c", newer)])

    expect((await caller.goals.list(mine)).map((goal) => goal.id)).toEqual(["c", "b", "a"])

    await caller.goals.setIcon({ ...mine, id: "a", icon: "🏁" })
    expect((await caller.goals.list(mine)).map((goal) => goal.id)).toEqual(["a", "c", "b"])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseUtc } from "@knight-os/core/datetime"
import { WORKSPACES } from "../test/data-caller"
import { closeWorlds, down, later, mine, openRoutineWorld } from "../test/routine-world"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-11T09:00:00.000Z"))
})

afterEach(async () => {
  vi.useRealTimers()
  await closeWorlds()
})

const theirs = { workspace: WORKSPACES.theirs }

// A release checklist: a timed review with a note under it, then a timed sign-off and an
// announcement in two parts.
const release = async () => {
  const world = await openRoutineWorld("Work")
  const base = { areaId: world.area.id, status: "todo" as const, origin: null }
  await world.activities.createMany([
    { ...base, id: "release", title: "Ship 2.3" },
    { ...base, id: "review", parentId: "release", title: "Review", timer: down(600) },
    { ...base, id: "signoff", parentId: "release", title: "Sign-off", timer: down(60) },
    { ...base, id: "announce", parentId: "release", title: "Announce" },
    { ...base, id: "post", parentId: "announce", title: "Post" },
    { ...base, id: "mail", parentId: "announce", title: "Mail" },
  ])
  return { ...world, base }
}

const playing = async (world: Awaited<ReturnType<typeof release>>) => {
  await world.routines.apply("release", { kind: "playAll" })
  return world
}

describe("a change to a running routine's tree", () => {
  it("keeps the routine playing after deleting a step that isn't playing", async () => {
    const { activities, routines, entries } = await playing(await release())

    await activities.delete("signoff")

    expect((await entries.running())?.activityId).toBe("review")
    const session = await routines.session("release")
    expect(session?.phase).toBe("running")
    expect(session?.leaves.map((leaf) => leaf.node.id)).toEqual(["review", "post", "mail"])
  })

  it("stops the running activity once it gains sub-activities", async () => {
    const { activities, entries, base } = await playing(await release())
    later(30)

    await activities.createMany([{ ...base, id: "diff", parentId: "review", title: "Read the diff" }])

    expect(await entries.running()).toBeNull()
    expect((await entries.list("review"))[0]?.endedAt).toBe("2026-11-11T09:00:30.000Z")
  })

  it("stops the timer when the activity playing is deleted", async () => {
    const { activities, routines, entries, base } = await release()
    await activities.createMany([{ ...base, id: "retro", title: "Retro" }])
    await activities.setTimer("retro", down(300))
    await routines.apply("retro", { kind: "playAll" })
    later(45)

    await activities.delete("retro")

    expect(await entries.running()).toBeNull()
    expect(await routines.playingRoutineId()).toBeNull()
  })

  it("closes a timer left running on an activity that's gone and finds the real routine", async () => {
    const { routines, entries } = await playing(await release())
    await entries.insert({
      id: "orphan",
      activityId: "gone",
      startedAt: parseUtc("2026-11-11T08:00:00.000Z"),
      endedAt: null,
      source: "timer",
      recording: "pending",
    })

    expect(await routines.playingRoutineId()).toBe("release")
    expect((await entries.raw("orphan"))?.endedAt).toBe("2026-11-11T09:00:00.000Z")
  })

  it("refuses a hand-over for a routine deleted meanwhile", async () => {
    const { activities, routines } = await playing(await release())
    await activities.delete("release")

    await expect(routines.apply("release", { kind: "sync" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    expect(await routines.playingRoutineId()).toBeNull()
  })
})

describe("deleting a parent", () => {
  it("hides it and everything under it behind one marker", async () => {
    const { caller, activities, repos, area } = await release()

    expect(await activities.delete("announce")).toEqual({ id: "announce" })

    for (const id of ["announce", "post", "mail"]) expect(await activities.byId(id)).toBeNull()
    expect((await caller.activities.list(mine)).map((row) => row.id).sort()).toEqual([
      "release",
      "review",
      "signoff",
    ])
    expect(
      (await caller.activities.subActivities({ ...mine, parentId: "release" })).map((row) => row.id)
    ).toEqual(["review", "signoff"])
    expect(await caller.activities.openCountsByArea(mine)).toEqual({ [area.id]: 3 })
    expect(await repos.deletions.has("activity:post")).toBe(false)
    expect(await repos.activities.byIdIncludingDeleted("post")).toMatchObject({
      parentId: "announce",
    })
  })

  it("closes timers running anywhere under it, but never rewrites one sync already ended", async () => {
    const { activities, entries, repos } = await release()
    const open = (id: string, activityId: string, startedAt: string) =>
      entries.insert({
        id,
        activityId,
        startedAt: parseUtc(startedAt),
        endedAt: null,
        source: "timer",
        recording: "pending",
      })
    await open("on-announce", "announce", "2026-11-11T08:30:00.000Z")
    await open("on-post", "post", "2026-11-11T08:50:00.000Z")
    await open("on-mail", "mail", "2026-11-11T08:40:00.000Z")
    await open("reconciled", "mail", "2026-11-11T08:20:00.000Z")
    await repos.timeEntries.update("reconciled", {
      reconciledEnd: parseUtc("2026-11-11T08:25:00.000Z"),
      by: "reconcile",
    })
    await open("elsewhere", "review", "2026-11-11T08:55:00.000Z")
    later(60)

    await activities.delete("announce")

    for (const id of ["on-announce", "on-post", "on-mail"]) {
      expect((await entries.raw(id))?.endedAt).toBe("2026-11-11T09:01:00.000Z")
    }
    expect(await entries.raw("reconciled")).toMatchObject({
      endedAt: null,
      reconciledEnd: "2026-11-11T08:25:00.000Z",
    })
    expect((await entries.raw("elsewhere"))?.endedAt).toBeNull()
  })

  it("is a no-op for an activity already deleted or never there", async () => {
    const { activities, caller } = await release()
    await activities.delete("announce")

    expect(await activities.delete("announce")).toBeNull()
    expect(await activities.delete("post")).toBeNull()
    expect(await activities.delete("nowhere")).toBeNull()
    expect(await caller.activities.delete({ ...theirs, id: "review" })).toBeNull()
    expect(await activities.byId("review")).not.toBeNull()
  })
})

describe("undoing a delete", () => {
  it("brings the whole tree back, and timers the delete stopped stay stopped", async () => {
    const { activities, routines, entries } = await release()
    await routines.apply("announce", { kind: "jumpTo", id: "post" })
    await routines.apply("announce", { kind: "play" })
    later(40)
    await activities.delete("announce")
    later(300)

    expect(await activities.restore("announce")).toBe(true)

    for (const [id, parentId] of [
      ["announce", "release"],
      ["post", "announce"],
      ["mail", "announce"],
    ] as const) {
      expect((await activities.byId(id))?.parentId).toBe(parentId)
    }
    expect(await entries.running()).toBeNull()
    expect(await entries.list("post")).toMatchObject([
      { startedAt: "2026-11-11T09:00:00.000Z", endedAt: "2026-11-11T09:00:40.000Z" },
    ])
    const back = await routines.session("release")
    expect(back?.phase).toBe("paused")
    expect(back?.current?.node.id).toBe("post")
  })

  it("brings back logged time with the activity", async () => {
    const { activities, entries } = await release()
    await entries.log([
      {
        activityId: "post",
        startedAt: parseUtc("2026-11-01T09:00:00.000Z"),
        endedAt: parseUtc("2026-11-01T09:30:00.000Z"),
      },
    ])
    const logged = await entries.list("post")

    await activities.delete("announce")
    expect(await entries.list("post")).toEqual([])
    await activities.restore("announce")

    expect(await entries.list("post")).toEqual(logged)
  })

  it("closes a timer running on a deleted activity, so undo doesn't count the gap", async () => {
    const { activities, entries } = await release()
    await entries.insert({
      id: "running",
      activityId: "signoff",
      startedAt: parseUtc("2026-11-11T08:59:30.000Z"),
      endedAt: null,
      source: "timer",
      recording: "pending",
    })

    await activities.delete("signoff")
    later(600)
    await activities.restore("signoff")

    expect(await entries.running()).toBeNull()
    expect((await entries.raw("running"))?.endedAt).toBe("2026-11-11T09:00:00.000Z")
  })

  it("drops values for choice options removed while the tree was hidden", async () => {
    const { caller, activities, base } = await release()
    const type = await caller.activityTypes.create({ ...mine, name: "Channel", color: "chart-1" })
    const where = await caller.activityFields.addToType({
      ...mine,
      typeId: type.id,
      name: "Where",
      kind: "choice",
      options: [{ label: "Blog" }, { label: "Forum" }],
    })
    const tags = await caller.activityFields.addToType({
      ...mine,
      typeId: type.id,
      name: "Tags",
      kind: "multiChoice",
      options: [{ label: "Launch" }, { label: "Docs" }],
    })
    const [blog, forum] = where.options
    const [launch, docs] = tags.options
    await activities.createMany([
      {
        ...base,
        id: "thread",
        parentId: "post",
        title: "Thread",
        typeId: type.id,
        fields: { [where.id]: blog!.id, [tags.id]: [launch!.id, docs!.id] },
      },
      {
        ...base,
        id: "digest",
        parentId: "mail",
        title: "Digest",
        typeId: type.id,
        fields: { [where.id]: forum!.id },
      },
    ])

    await activities.delete("announce")
    await caller.activityFields.removeOption({ ...mine, fieldId: where.id, optionId: blog!.id })
    await caller.activityFields.removeOption({ ...mine, fieldId: tags.id, optionId: docs!.id })
    await activities.restore("announce")

    expect((await activities.byId("thread"))?.fields).toEqual({ [tags.id]: [launch!.id] })
    expect((await activities.byId("digest"))?.fields).toEqual({ [where.id]: forum!.id })
  })

  it("brings an activity whose parent is gone too back at the top", async () => {
    const { activities } = await release()
    await activities.delete("post")
    await activities.delete("announce")

    expect(await activities.restore("post")).toBe(true)
    expect((await activities.byId("post"))?.parentId).toBeNull()

    expect(await activities.restore("announce")).toBe(true)
    expect((await activities.byId("announce"))?.parentId).toBe("release")
    expect((await activities.byId("post"))?.parentId).toBeNull()
    expect((await activities.byId("mail"))?.parentId).toBe("announce")
  })

  it("leaves a part deleted on its own hidden when its parent comes back", async () => {
    const { activities } = await release()
    await activities.delete("post")
    await activities.delete("announce")

    await activities.restore("announce")

    expect(await activities.byId("mail")).not.toBeNull()
    expect(await activities.byId("post")).toBeNull()
  })

  it("is false for an activity that isn't deleted, isn't there, or is another workspace's", async () => {
    const { activities, caller } = await release()
    expect(await activities.restore("review")).toBe(false)
    expect(await activities.restore("nowhere")).toBe(false)
    await activities.delete("review")
    expect(await caller.activities.restore({ ...theirs, id: "review" })).toBe(false)
    expect(await activities.byId("review")).toBeNull()
    expect(await activities.restore("review")).toBe(true)
    expect(await activities.restore("review")).toBe(false)
  })
})

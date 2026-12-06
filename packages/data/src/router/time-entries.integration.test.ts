import { afterEach, describe, expect, it, vi } from "vitest"
import { now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { makeRepos } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import { effectiveEndOf, type Recording } from "../schema/time-entries"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

const at = (time: string) => parseUtc(`2026-11-01T${time}.000Z`)

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const home = await caller.areas.ensureDefault({ ...mine, workspaceName: "Knight Life" })
  const create = async (
    title: string,
    extra: { parentId?: string; status?: "todo" | "done" } = {}
  ) => {
    const id = uuidV7()
    await caller.activities.createMany({
      ...mine,
      activities: [{ id, areaId: home.id, title, status: extra.status ?? "todo", parentId: extra.parentId }],
    })
    return id
  }
  const list = (activityId: string) => caller.timeEntries.list({ ...mine, activityId })
  const timer = async (
    activityId: string,
    entry: {
      startedAt: UtcDatetime
      endedAt: UtcDatetime | null
      reconciledEnd?: UtcDatetime | null
      recording?: Recording
    }
  ) => {
    const id = uuidV7()
    await repos.timeEntries.insert({
      id,
      workspaceId: WORKSPACES.mine,
      activityId,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      reconciledEnd: entry.reconciledEnd ?? null,
      source: "timer",
      recording: entry.recording ?? "pending",
      loggedAt: null,
    })
    return id
  }
  const markDeleted = (id: string) =>
    repos.deletions.mark(deletionKey("activity", id), parseUtc(now()))
  const unmark = (id: string) => repos.deletions.unmark(deletionKey("activity", id))
  return { caller, repos, home, create, list, timer, markDeleted, unmark }
}

describe("timeEntries.log", () => {
  it("logs time typed in afterwards as manual entries, several at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-11-11T09:00:00.000Z"))
    const { caller, create, list } = await setup()
    const warmUp = await create("Warm-up")
    const bench = await create("Bench press")

    const logged = await caller.timeEntries.log({
      ...mine,
      sessions: [
        { activityId: warmUp, startedAt: at("09:00:00"), endedAt: at("09:10:00") },
        { activityId: bench, startedAt: at("09:10:00"), endedAt: at("09:35:00") },
      ],
    })

    expect(logged).toHaveLength(2)
    expect(await list(warmUp)).toEqual([
      expect.objectContaining({
        activityId: warmUp,
        startedAt: at("09:00:00"),
        endedAt: at("09:10:00"),
        source: "manual",
        recording: null,
        loggedAt: "2026-11-11T09:00:00.000Z",
        startedBy: "user",
        reconciledEnd: null,
        by: null,
      }),
    ])
    expect((await list(bench)).map((entry) => [entry.startedAt, entry.endedAt])).toEqual([
      [at("09:10:00"), at("09:35:00")],
    ])
  })

  it("refuses a logged session that is empty, over 24 hours or in the future", async () => {
    const { caller, create, list } = await setup()
    const run = await create("Run")
    const start = at("09:00:00")
    const refuse = (startedAt: UtcDatetime, endedAt: UtcDatetime, message: string) =>
      expect(
        caller.timeEntries.log({ ...mine, sessions: [{ activityId: run, startedAt, endedAt }] })
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message })

    await refuse(start, start, "A logged session needs some time.")
    await refuse(start, at("08:00:00"), "A logged session needs some time.")
    await refuse(
      start,
      parseUtc("2026-11-02T09:00:01.000Z"),
      "A logged session can be at most 24 hours."
    )
    await refuse(
      parseUtc("2100-01-01T00:00:00.000Z"),
      parseUtc("2100-01-01T01:00:00.000Z"),
      "A logged session can't end in the future."
    )
    expect(await list(run)).toEqual([])
  })

  it("saves none of a split log when one activity is missing", async () => {
    const { caller, create, list } = await setup()
    const run = await create("Run")
    const span = { startedAt: at("09:00:00"), endedAt: at("09:30:00") }
    await expect(
      caller.timeEntries.log({
        ...mine,
        sessions: [
          { activityId: run, ...span },
          { activityId: "missing", ...span },
        ],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "That activity doesn't exist." })
    expect(await list(run)).toEqual([])
  })

  it("won't log time on another workspace's activity", async () => {
    const { caller, create, list } = await setup()
    const run = await create("Run")
    await expect(
      caller.timeEntries.log({
        ...theirs,
        sessions: [{ activityId: run, startedAt: at("09:00:00"), endedAt: at("09:30:00") }],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "That activity doesn't exist." })
    expect(await list(run)).toEqual([])
  })

  it("keeps a client-supplied id and refuses one already used", async () => {
    const { caller, create, list } = await setup()
    const run = await create("Run")
    const entryId = uuidV7()
    const span = { startedAt: at("09:00:00"), endedAt: at("09:30:00") }

    await caller.timeEntries.log({ ...mine, sessions: [{ id: entryId, activityId: run, ...span }] })
    expect((await list(run)).map((entry) => entry.id)).toEqual([entryId])

    await expect(
      caller.timeEntries.log({ ...mine, sessions: [{ id: entryId, activityId: run, ...span }] })
    ).rejects.toMatchObject({ code: "CONFLICT", message: `${entryId} is already used.` })

    const twice = uuidV7()
    await expect(
      caller.timeEntries.log({
        ...mine,
        sessions: [
          { id: twice, activityId: run, ...span },
          { id: twice, activityId: run, ...span },
        ],
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await list(run)).toHaveLength(1)
  })
})

describe("timeEntries.running", () => {
  it("returns the open timer, but not one a reconcile already ended", async () => {
    const { caller, create, timer } = await setup()
    const run = await create("Run")
    const read = await create("Read")
    expect(await caller.timeEntries.running(mine)).toBeNull()

    await timer(read, { startedAt: at("10:00:00"), endedAt: null, reconciledEnd: at("10:20:00") })
    expect(await caller.timeEntries.running(mine)).toBeNull()

    const open = await timer(run, { startedAt: at("09:00:00"), endedAt: null })
    expect(await caller.timeEntries.running(mine)).toMatchObject({
      id: open,
      activityId: run,
      source: "timer",
      recording: "pending",
      startedBy: "user",
    })
    expect(await caller.timeEntries.running(theirs)).toBeNull()
  })

  it("counts an entry only up to the earlier of its end and its reconciled end", () => {
    expect(effectiveEndOf({ endedAt: null, reconciledEnd: null })).toBeNull()
    expect(effectiveEndOf({ endedAt: at("09:30:00"), reconciledEnd: null })).toBe(at("09:30:00"))
    expect(effectiveEndOf({ endedAt: null, reconciledEnd: at("09:20:00") })).toBe(at("09:20:00"))
    expect(effectiveEndOf({ endedAt: at("09:30:00"), reconciledEnd: at("09:20:00") })).toBe(
      at("09:20:00")
    )
    expect(effectiveEndOf({ endedAt: at("09:10:00"), reconciledEnd: at("09:20:00") })).toBe(
      at("09:10:00")
    )
  })
})

describe("time typed in with activities", () => {
  it("createMany logs the time and finishes done activities when the time ended", async () => {
    const { caller, home, list } = await setup()
    const done = uuidV7()
    const open = uuidV7()
    await caller.activities.createMany({
      ...mine,
      activities: [
        { id: done, areaId: home.id, title: "Run", status: "done" },
        { id: open, areaId: home.id, title: "Stretch", status: "todo" },
      ],
      logged: [
        { activityId: done, startedAt: at("09:00:00"), endedAt: at("09:30:00") },
        { activityId: open, startedAt: at("09:30:00"), endedAt: at("09:45:00") },
      ],
    })

    expect((await caller.activities.byId({ ...mine, id: done }))?.completedAt).toBe(at("09:45:00"))
    expect((await caller.activities.byId({ ...mine, id: open }))?.completedAt).toBeNull()
    expect(await list(done)).toHaveLength(1)
    expect(await list(open)).toHaveLength(1)
  })

  it("createMany saves no activity when the logged time is refused", async () => {
    const { caller, home } = await setup()
    const id = uuidV7()
    await expect(
      caller.activities.createMany({
        ...mine,
        activities: [{ id, areaId: home.id, title: "Run", status: "done" }],
        logged: [{ activityId: id, startedAt: at("09:00:00"), endedAt: at("09:00:00") }],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await caller.activities.byId({ ...mine, id })).toBeNull()
  })

  it("addSeries puts the time on an empty parent and finishes done repeats", async () => {
    const { caller, home, create, list } = await setup()
    const parent = await create("Intervals")
    const repeat = uuidV7()
    await caller.activities.addSeries({
      ...mine,
      parentId: parent,
      holder: { areaId: home.id, title: "Intervals", status: "todo" },
      repeats: [{ id: repeat, areaId: home.id, title: "Sprint", status: "done" }],
      logged: [{ startedAt: at("09:00:00"), endedAt: at("09:20:00") }],
    })

    expect((await list(parent)).map((entry) => entry.endedAt)).toEqual([at("09:20:00")])
    expect((await caller.activities.byId({ ...mine, id: repeat }))?.completedAt).toBe(
      at("09:20:00")
    )
  })

  it("addSeries puts the time on the new holder when the parent already has sub-activities", async () => {
    const { caller, home, create, list } = await setup()
    const parent = await create("Practice")
    await create("Scales", { parentId: parent })
    const holder = uuidV7()
    const repeat = uuidV7()
    await caller.activities.addSeries({
      ...mine,
      parentId: parent,
      holder: { id: holder, areaId: home.id, title: "Etudes", status: "done" },
      repeats: [{ id: repeat, areaId: home.id, title: "Etude", status: "todo" }],
      logged: [{ startedAt: at("09:00:00"), endedAt: at("09:40:00") }],
    })

    expect(await list(parent)).toEqual([])
    expect((await list(holder)).map((entry) => entry.endedAt)).toEqual([at("09:40:00")])
    expect((await caller.activities.byId({ ...mine, id: holder }))?.completedAt).toBe(
      at("09:40:00")
    )
    expect((await caller.activities.byId({ ...mine, id: repeat }))?.completedAt).toBeNull()
  })
})

describe("activities.logTime", () => {
  it("replaces ended pending timer time on done activities in the subtree only", async () => {
    const { caller, create, list, timer } = await setup()
    const parent = await create("Workout", { status: "done" })
    const doneStep = await create("Warm-up", { parentId: parent, status: "done" })
    const openStep = await create("Cool-down", { parentId: parent })
    const elsewhere = await create("Read", { status: "done" })

    const waiting = await timer(doneStep, { startedAt: at("08:00:00"), endedAt: at("08:10:00") })
    const recorded = await timer(doneStep, {
      startedAt: at("08:10:00"),
      endedAt: at("08:20:00"),
      recording: "recorded",
    })
    const running = await timer(doneStep, { startedAt: at("08:30:00"), endedAt: null })
    const stillOpen = await timer(openStep, { startedAt: at("08:00:00"), endedAt: at("08:05:00") })
    const outside = await timer(elsewhere, { startedAt: at("08:00:00"), endedAt: at("08:05:00") })

    const logged = await caller.activities.logTime({
      ...mine,
      sessions: [{ activityId: parent, startedAt: at("09:00:00"), endedAt: at("09:30:00") }],
    })
    expect(logged).toEqual([expect.objectContaining({ activityId: parent, source: "manual" })])

    const recordingOf = async (activityId: string) =>
      Object.fromEntries(
        (await list(activityId)).map((entry) => [entry.id, entry.recording])
      )
    expect(await recordingOf(doneStep)).toEqual({
      [waiting]: "discarded",
      [recorded]: "recorded",
      [running]: "pending",
    })
    expect(await recordingOf(openStep)).toEqual({ [stillOpen]: "pending" })
    expect(await recordingOf(elsewhere)).toEqual({ [outside]: "pending" })
    expect((await caller.activities.byId({ ...mine, id: parent }))?.status).toBe("done")
  })
})

describe("deleted activities", () => {
  it("hides time entries under a deleted activity or parent and shows them again on undo", async () => {
    const { caller, create, list, timer, markDeleted, unmark } = await setup()
    const parent = await create("Workout")
    const step = await create("Run", { parentId: parent })
    await caller.timeEntries.log({
      ...mine,
      sessions: [{ activityId: step, startedAt: at("09:00:00"), endedAt: at("09:30:00") }],
    })
    const open = await timer(step, { startedAt: at("10:00:00"), endedAt: null })
    const logged = await list(step)
    expect(logged).toHaveLength(2)

    await markDeleted(step)
    expect(await list(step)).toEqual([])
    expect(await caller.timeEntries.running(mine)).toBeNull()
    await unmark(step)
    expect(await list(step)).toEqual(logged)

    await markDeleted(parent)
    expect(await list(step)).toEqual([])
    expect(await caller.timeEntries.running(mine)).toBeNull()
    await unmark(parent)
    expect(await list(step)).toEqual(logged)
    expect((await caller.timeEntries.running(mine))?.id).toBe(open)
  })
})

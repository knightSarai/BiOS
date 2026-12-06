import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import { addTimeDraft, countedOf, logPlan } from "../domain/log-time"
import { findNode, heldSeconds, runningEntry, tookSeconds, type Session } from "../domain/routine"
import { closeWorlds, later, mine, openRoutineWorld } from "../test/routine-world"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-11T09:00:00.000Z"))
})

afterEach(async () => {
  vi.useRealTimers()
  await closeWorlds()
})

const down = (seconds: number) => ({ mode: "down" as const, seconds, sound: "bell" as const })
const up = { mode: "up" as const, sound: "bell" as const }

const COUNTDOWN_PARENT = "An activity with sub-activities can't use a countdown timer."

type World = Awaited<ReturnType<typeof openRoutineWorld>>

const setup = async () => {
  const world = await openRoutineWorld("Life")
  const base = { areaId: world.area.id, status: "todo" as const, origin: null }
  await world.activities.createMany([
    { ...base, id: "tea", title: "Steep tea", timer: down(60) },
    { ...base, id: "read", title: "Read chapter 4", timer: up },
    { ...base, id: "run", title: "Run", timer: up },
    { ...base, id: "guitar", title: "Guitar practice", timer: up },
    { ...base, id: "tuning", parentId: "guitar", title: "Tuning", timer: down(60) },
    { ...base, id: "scales", parentId: "guitar", title: "Scales", timer: down(120) },
  ])
  return { ...world, base }
}

const timerDone = (world: World, id: string) =>
  world.caller.activities.setStatus({ ...mine, id, status: "done", recordTime: true })

const recordings = async (world: World, activityId: string) =>
  (await world.entries.list(activityId)).map((entry) =>
    entry.source === "timer" ? entry.recording : "manual"
  )

const sessionFor = async (world: World, id: string) => {
  const session = await world.routines.session(id)
  if (!session) throw new Error(`Expected a routine for ${id}`)
  return session
}

const held = (session: Session, id: string) => {
  const node = findNode(session.root, id)
  if (!node) throw new Error(`Expected ${id} in the routine`)
  return heldSeconds(session.run, node, session.now)
}

// Run with a first lap of a minute and a second of a minute and a half, still on the second.
const lappedRun = async (world: World) => {
  await world.routines.apply("run", { kind: "playAll" })
  later(60)
  await world.routines.apply("run", { kind: "lap" })
  later(90)
  const laps = await world.activities.children("run")
  const lapId = (title: string) => {
    const lap = laps.find((row) => row.title === title)
    if (!lap) throw new Error(`Expected ${title}`)
    return lap.id
  }
  return { lap1: lapId("Lap 1"), lap2: lapId("Lap 2") }
}

describe("a parent never counts down", () => {
  it("refuses a countdown on an activity with sub-activities", async () => {
    const world = await setup()

    await expect(world.activities.setTimer("guitar", down(300))).rejects.toThrow(COUNTDOWN_PARENT)
    await world.activities.setTimer("guitar", { mode: "up", sound: "chime" })
    expect((await world.activities.byId("guitar"))?.timer).toEqual({ mode: "up", sound: "chime" })
  })

  it("refuses a countdown on a parent created with its sub-activities", async () => {
    const world = await setup()

    await expect(
      world.activities.createMany([
        { ...world.base, id: "hiit", title: "Intervals", timer: down(600) },
        { ...world.base, id: "round", parentId: "hiit", title: "Round", timer: down(30) },
      ])
    ).rejects.toThrow(COUNTDOWN_PARENT)
    expect(await world.activities.byId("hiit")).toBeNull()
  })

  it("turns an activity's countdown into a stopwatch with its sound once it gains a sub-activity", async () => {
    const world = await setup()

    await world.activities.createMany([
      { ...world.base, id: "leaves", parentId: "tea", title: "Weigh the leaves" },
    ])

    expect((await world.activities.byId("tea"))?.timer).toEqual(up)
  })

  it("turns the countdown into a stopwatch when repeats go under the activity", async () => {
    const world = await setup()

    await world.activities.addSeries(
      "tea",
      { areaId: world.area.id, title: "Steep tea", status: "todo" },
      [
        { areaId: world.area.id, title: "Steep 1", status: "todo", timer: down(30), generated: "step" },
        { areaId: world.area.id, title: "Steep 2", status: "todo", timer: down(30), generated: "step" },
      ]
    )

    const tea = await world.activities.byId("tea")
    expect(tea?.timer).toEqual(up)
    expect(tea?.series).toBe(true)
    expect((await world.activities.children("tea")).map((row) => row.timer)).toEqual([
      down(30),
      down(30),
    ])
  })

  it("gives the activity holding repeats among other sub-activities a stopwatch, never a countdown", async () => {
    const world = await setup()

    await world.activities.addSeries(
      "guitar",
      { id: "drills", areaId: world.area.id, title: "Drills", status: "todo", timer: down(300) },
      [{ areaId: world.area.id, title: "Drill 1", status: "todo", timer: down(30), generated: "step" }]
    )

    expect((await world.activities.byId("drills"))?.timer).toEqual(up)
  })

  it("turns the countdown into a stopwatch when an activity is moved under it", async () => {
    const world = await setup()

    await world.caller.activities.setParent({ ...mine, id: "read", parentId: "tea" })

    expect((await world.activities.byId("tea"))?.timer).toEqual(up)
  })
})

describe("Done from the timer", () => {
  it("stops a running stopwatch, finishes it and keeps the time it ran", async () => {
    const world = await setup()
    await world.routines.apply("read", { kind: "playAll" })
    later(90)

    const result = await timerDone(world, "read")

    expect(result?.activity.status).toBe("done")
    expect(result?.discarded).toEqual([])
    expect(await recordings(world, "read")).toEqual(["recorded"])
    expect(await world.entries.running()).toBeNull()
    const done = await sessionFor(world, "read")
    expect(runningEntry(done.run)).toBeNull()
    expect(done.phase).toBe("finished")
    expect(held(done, "read")).toBe(90)
    expect(await world.routines.active()).toBeNull()
  })

  it("keeps a paused stopwatch's time", async () => {
    const world = await setup()
    await world.routines.apply("read", { kind: "playAll" })
    later(40)
    await world.routines.apply("read", { kind: "pause" })

    await timerDone(world, "read")

    expect(held(await sessionFor(world, "read"), "read")).toBe(40)
  })

  it("keeps a countdown's time once it ended", async () => {
    const world = await setup()
    await world.routines.apply("tea", { kind: "playAll" })
    later(75)
    await world.routines.apply("tea", { kind: "sync" })

    await timerDone(world, "tea")

    expect(await recordings(world, "tea")).toEqual(["recorded"])
    expect(held(await sessionFor(world, "tea"), "tea")).toBe(60)
  })

  it("finishes a step in the middle of a routine and moves on to the next", async () => {
    const world = await setup()
    await world.routines.apply("guitar", { kind: "playAll" })
    later(20)

    await timerDone(world, "tuning")

    expect((await world.activities.byId("tuning"))?.status).toBe("done")
    expect(await recordings(world, "tuning")).toEqual(["recorded"])
    const session = await sessionFor(world, "guitar")
    expect(session.phase).toBe("running")
    expect(session.current?.node.id).toBe("scales")
  })

  it("stops a routine finished partway, keeping the time of what ran", async () => {
    const world = await setup()
    await world.routines.apply("guitar", { kind: "playAll" })
    later(70)

    const result = await timerDone(world, "guitar")

    expect(result?.discarded).toEqual([])
    expect(await world.entries.running()).toBeNull()
    const done = await sessionFor(world, "guitar")
    expect(held(done, "tuning")).toBe(60)
    expect(held(done, "scales")).toBe(10)
    expect(held(done, "guitar")).toBe(70)
  })

  it("finishes the lap still running with its run, and every lap keeps its own time", async () => {
    const world = await setup()
    const { lap1, lap2 } = await lappedRun(world)

    const result = await timerDone(world, "run")

    expect(result?.discarded).toEqual([])
    expect(await world.entries.running()).toBeNull()
    expect((await world.activities.byId("run"))?.status).toBe("done")
    expect((await world.activities.byId(lap1))?.status).toBe("done")
    expect((await world.activities.byId(lap2))?.status).toBe("done")
    expect(await recordings(world, lap1)).toEqual(["recorded"])
    expect(await recordings(world, lap2)).toEqual(["recorded"])
    const done = await sessionFor(world, "run")
    expect(held(done, lap1)).toBe(60)
    expect(held(done, lap2)).toBe(90)
    expect(held(done, "run")).toBe(150)
  })

  it("leaves Done from the Status discarding the time and offering it back", async () => {
    const world = await setup()
    await world.routines.apply("read", { kind: "playAll" })
    later(30)

    const result = await world.activities.setStatus("read", "done")

    expect(result?.discarded.map((stretch) => stretch.seconds)).toEqual([30])
    expect(await recordings(world, "read")).toEqual(["discarded"])
  })
})

describe("a lap's own time", () => {
  it("reads on a finished lap before its run is done", async () => {
    const world = await setup()
    const { lap1 } = await lappedRun(world)

    const session = await sessionFor(world, "run")
    const lap = findNode(session.root, lap1)!

    expect(heldSeconds(session.run, lap, session.now)).toBe(0)
    expect(tookSeconds(session.run, lap, session.now)).toBe(60)
  })

  it("reads no time on an activity whose time Done discarded", async () => {
    const world = await setup()
    await world.routines.apply("read", { kind: "playAll" })
    later(30)
    await world.activities.setStatus("read", "done")

    const session = await sessionFor(world, "read")

    expect(tookSeconds(session.run, session.root, session.now)).toBe(0)
  })

  it("goes back on each lap when the time Done offered is added as it was", async () => {
    const world = await setup()
    const { lap1, lap2 } = await lappedRun(world)
    await world.routines.apply("run", { kind: "pause" })
    const result = await world.activities.setStatus("run", "done")
    const counted = countedOf(result?.discarded ?? [])
    expect(counted.byActivity?.map((stretch) => [stretch.activityId, stretch.seconds])).toEqual([
      [lap1, 60],
      [lap2, 90],
    ])
    const session = await sessionFor(world, "run")

    const plan = logPlan(session.root, addTimeDraft(counted, "UTC"), "UTC", parseUtc(now()), counted)
    if ("error" in plan) throw new Error(plan.error)
    expect(plan.sessions.map((each) => each.activityId)).toEqual([lap1, lap2])
    await world.activities.logTime(plan.sessions)

    const logged = await sessionFor(world, "run")
    expect(held(logged, lap1)).toBe(60)
    expect(held(logged, lap2)).toBe(90)
    expect(held(logged, "run")).toBe(150)
  })

  it("goes on the run as one total when the time was changed by hand", async () => {
    const world = await setup()
    await lappedRun(world)
    await world.routines.apply("run", { kind: "pause" })
    const result = await world.activities.setStatus("run", "done")
    const counted = countedOf(result?.discarded ?? [])
    const session = await sessionFor(world, "run")

    const plan = logPlan(
      session.root,
      { ...addTimeDraft(counted, "UTC"), took: "03:00" },
      "UTC",
      parseUtc(now()),
      counted
    )

    if ("error" in plan) throw new Error(plan.error)
    expect(plan.sessions.map((each) => [each.activityId, each.startedAt, each.endedAt])).toEqual([
      ["run", "2026-11-11T08:59:30.000Z", "2026-11-11T09:02:30.000Z"],
    ])
  })
})

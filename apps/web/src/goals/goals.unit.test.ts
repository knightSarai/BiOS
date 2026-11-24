import { describe, expect, it } from "vitest"
import { goalGroups } from "./order"
import { goalProgress, progressByGoal } from "./progress"

const activity = (
  status: "backlog" | "todo" | "progress" | "done" | "canceled",
  overrides: {
    goalId?: string | null
    areaId?: string
    generated?: "step" | null
  } = {}
) => ({
  goalId: "g1",
  areaId: "music",
  generated: null,
  status,
  ...overrides,
})

describe("goal progress", () => {
  it("counts done and open work, leaving out canceled activities", () => {
    const progress = goalProgress([
      activity("done"),
      activity("done"),
      activity("progress"),
      activity("backlog"),
      activity("canceled"),
    ])
    expect(progress).toMatchObject({ open: 2, done: 2, total: 4 })
  })

  it("leaves out the steps a routine made for itself", () => {
    const progress = goalProgress([
      activity("done"),
      activity("done", { generated: "step" }),
      activity("todo", { generated: "step" }),
    ])
    expect(progress).toMatchObject({ open: 0, done: 1, total: 1 })
  })

  it("lists the areas its counted activities are filed in", () => {
    const progress = goalProgress([
      activity("done", { areaId: "music" }),
      activity("todo", { areaId: "home" }),
      activity("canceled", { areaId: "work" }),
    ])
    expect([...progress.areaIds]).toEqual(["music", "home"])
  })

  it("groups the workspace's activities by goal", () => {
    const byGoal = progressByGoal([
      activity("done", { goalId: "g1" }),
      activity("todo", { goalId: "g2" }),
      activity("todo", { goalId: null }),
    ])
    expect(byGoal.get("g1")).toMatchObject({ done: 1, total: 1 })
    expect(byGoal.get("g2")).toMatchObject({ open: 1, total: 1 })
    expect(byGoal.size).toBe(2)
  })
})

describe("goal list order", () => {
  const goal = (
    title: string,
    status: "active" | "one-day" | "achieved" | "dropped",
    targetMonth: string | null
  ) => ({ title, status, targetMonth })

  it("puts active goals first, then One Day, Achieved and Dropped", () => {
    const groups = goalGroups([
      goal("Write a novel draft", "dropped", "2026-06"),
      goal("Run a half marathon", "one-day", "2027-10"),
      goal("Renovate the balcony", "achieved", "2026-09"),
      goal("Ship 1.0", "active", "2026-12"),
    ])
    expect(groups.map((group) => group.status)).toEqual([
      "active",
      "one-day",
      "achieved",
      "dropped",
    ])
  })

  it("sorts by target month, soonest first, with no target last and titles breaking ties", () => {
    const [active] = goalGroups([
      goal("Play Clair de Lune", "active", "2027-03"),
      goal("Learn Japanese", "active", null),
      goal("Ship 1.0", "active", "2026-12"),
      goal("Read 24 books", "active", "2026-12"),
    ])
    expect(active?.goals.map((row) => row.title)).toEqual([
      "Read 24 books",
      "Ship 1.0",
      "Play Clair de Lune",
      "Learn Japanese",
    ])
  })
})

import type { GoalRow } from "@knight-os/data/schema"
import { GOAL_STATUSES } from "./status"

type OrderedGoal = Pick<GoalRow, "status" | "targetMonth" | "title">

// Soonest target first; goals without one go last. Titles break ties so the
// order holds still while a goal is edited.
const byTargetMonth = (a: OrderedGoal, b: OrderedGoal) => {
  if (a.targetMonth !== b.targetMonth) {
    if (a.targetMonth === null) return 1
    if (b.targetMonth === null) return -1
    return a.targetMonth.localeCompare(b.targetMonth)
  }
  return a.title.localeCompare(b.title)
}

const goalGroups = <Goal extends OrderedGoal>(goals: Goal[]) =>
  GOAL_STATUSES.map((status) => ({
    status,
    goals: goals
      .filter((goal) => goal.status === status)
      .toSorted(byTargetMonth),
  })).filter((group) => group.goals.length > 0)

export { byTargetMonth, goalGroups }

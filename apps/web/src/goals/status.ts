const GOAL_STATUSES = ["active", "one-day", "achieved", "dropped"] as const

type GoalStatus = (typeof GOAL_STATUSES)[number]

const goalStatusLabels: Record<GoalStatus, string> = {
  active: "Active",
  "one-day": "One Day",
  achieved: "Achieved",
  dropped: "Dropped",
}

const isOpenGoal = (status: GoalStatus) =>
  status === "active" || status === "one-day"

export { GOAL_STATUSES, goalStatusLabels, isOpenGoal }
export type { GoalStatus }

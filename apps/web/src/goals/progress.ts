import { isOpenStatus } from "@/activities/status"
import type { ActivityRow } from "@knight-os/data/schema"

type GoalActivity = Pick<
  ActivityRow,
  "goalId" | "areaId" | "status" | "generated"
>

type GoalProgress = {
  open: number
  done: number
  total: number
  areaIds: ReadonlySet<string>
}

const EMPTY_PROGRESS: GoalProgress = {
  open: 0,
  done: 0,
  total: 0,
  areaIds: new Set(),
}

// Canceled activities aren't work towards the goal, and a routine's own steps
// are already counted by the activity that runs them.
const counts = (activity: GoalActivity) =>
  activity.generated === null && activity.status !== "canceled"

const goalProgress = (activities: GoalActivity[]): GoalProgress => {
  const counted = activities.filter(counts)
  return {
    open: counted.filter((activity) => isOpenStatus(activity.status)).length,
    done: counted.filter((activity) => activity.status === "done").length,
    total: counted.length,
    areaIds: new Set(counted.map((activity) => activity.areaId)),
  }
}

const progressByGoal = (activities: GoalActivity[]) => {
  const byGoal = Map.groupBy(
    activities.filter(
      (activity): activity is GoalActivity & { goalId: string } =>
        activity.goalId !== null
    ),
    (activity) => activity.goalId
  )
  return new Map(
    [...byGoal].map(([goalId, rows]) => [goalId, goalProgress(rows)])
  )
}

export { EMPTY_PROGRESS, goalProgress, progressByGoal }
export type { GoalProgress }

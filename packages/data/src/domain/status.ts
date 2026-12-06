import { z } from "zod"

export const ACTIVITY_STATUSES = ["backlog", "todo", "progress", "done", "canceled"] as const

export const activityStatusSchema = z.enum(ACTIVITY_STATUSES)

export type ActivityStatus = z.infer<typeof activityStatusSchema>

export const statusLabels: Record<ActivityStatus, string> = {
  backlog: "Backlog",
  todo: "To do",
  progress: "In progress",
  done: "Done",
  canceled: "Canceled",
}

export const isOpenStatus = (status: ActivityStatus) =>
  status !== "done" && status !== "canceled"

import { z } from "zod"

export const GOAL_STATUSES = ["active", "one-day", "achieved", "dropped"] as const

export const goalStatusSchema = z.enum(GOAL_STATUSES)

export type GoalStatus = z.infer<typeof goalStatusSchema>

export const goalStatusLabels: Record<GoalStatus, string> = {
  active: "Active",
  "one-day": "One Day",
  achieved: "Achieved",
  dropped: "Dropped",
}

export const isOpenGoal = (status: GoalStatus) =>
  status === "active" || status === "one-day"

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
]

export const TARGET_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

export const isTargetMonth = (value: string) => TARGET_MONTH_PATTERN.test(value)

export const targetMonthSchema = z
  .string()
  .regex(TARGET_MONTH_PATTERN, "Use a month like 2027-03.")

export const formatTargetMonth = (value: string) =>
  isTargetMonth(value)
    ? `${MONTHS[Number(value.slice(5, 7)) - 1]} ${value.slice(0, 4)}`
    : value

export const monthsOfYear = (year: number) =>
  MONTHS.map((label, index) => ({
    value: `${year}-${String(index + 1).padStart(2, "0")}`,
    label,
  }))

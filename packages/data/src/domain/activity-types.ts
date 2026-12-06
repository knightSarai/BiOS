import { z } from "zod"
import type { AreaColor } from "./areas"
import { ACTIVITY_STATUSES, statusLabels, type ActivityStatus } from "./status"

export type TypeColor = AreaColor

export const statusNamesSchema = z.partialRecord(z.enum(ACTIVITY_STATUSES), z.string())

export type StatusNames = Partial<Record<ActivityStatus, string>>

export const statusName = (status: ActivityStatus, names: StatusNames | null) =>
  names?.[status]?.trim() || statusLabels[status]

export const cleanStatusNames = (names: StatusNames): StatusNames =>
  Object.fromEntries(
    ACTIVITY_STATUSES.flatMap((status) => {
      const name = names[status]?.trim()
      return name ? [[status, name] as const] : []
    })
  )

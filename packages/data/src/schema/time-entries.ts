import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { utcTimestamp } from "./helpers"

export const TIME_ENTRY_SOURCES = ["timer", "manual"] as const

export type TimeEntrySource = (typeof TIME_ENTRY_SOURCES)[number]

// A timer entry waits as pending until its activity is done, then is recorded or discarded.
export const RECORDINGS = ["pending", "recorded", "discarded"] as const

export type Recording = (typeof RECORDINGS)[number]

// A handover entry was started by an automatic routine step hand-over.
export const STARTED_BY_VALUES = ["user", "handover"] as const

export type StartedBy = (typeof STARTED_BY_VALUES)[number]

export const RECONCILE_BY_VALUES = ["reconcile"] as const

export type ReconcileBy = (typeof RECONCILE_BY_VALUES)[number]

export const timeEntries = sqliteTable(
  "time_entries",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    activityId: text("activity_id").notNull(),
    startedAt: utcTimestamp("started_at").notNull(),
    endedAt: utcTimestamp("ended_at"),
    // Set when sync finds two timers running at once; the entry counts only up to here.
    reconciledEnd: utcTimestamp("reconciled_end"),
    source: text("source").$type<TimeEntrySource>().notNull(),
    recording: text("recording").$type<Recording | null>(),
    loggedAt: utcTimestamp("logged_at"),
    startedBy: text("started_by").$type<StartedBy>().notNull().default("user"),
    by: text("by").$type<ReconcileBy | null>(),
  },
  (t) => [
    index("time_entries_workspace_activity_idx").on(t.workspaceId, t.activityId),
    index("time_entries_workspace_started_idx").on(t.workspaceId, t.startedAt),
  ]
)

export type TimeEntryRecord = InferSelectModel<typeof timeEntries>
export type NewTimeEntryRecord = InferInsertModel<typeof timeEntries>

type TimeEntryBase = {
  id: string
  workspaceId: string
  activityId: string
  startedAt: UtcDatetime
  endedAt: UtcDatetime | null
  reconciledEnd: UtcDatetime | null
  startedBy: StartedBy
  by: ReconcileBy | null
}

export type TimeEntryRow = TimeEntryBase &
  (
    | { source: "timer"; recording: Recording; loggedAt: null }
    | { source: "manual"; endedAt: UtcDatetime; loggedAt: UtcDatetime; recording: null }
  )

export const effectiveEndOf = (
  entry: Pick<TimeEntryBase, "endedAt" | "reconciledEnd">
): UtcDatetime | null => {
  const { endedAt, reconciledEnd } = entry
  if (endedAt === null) return reconciledEnd
  if (reconciledEnd === null) return endedAt
  return reconciledEnd < endedAt ? reconciledEnd : endedAt
}

import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { utcTimestamp } from "./helpers"

// Where a routine's timer is, keyed by the routine's top activity.
export const routineRuns = sqliteTable(
  "routine_runs",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    cursor: text("cursor"),
    passed: text("passed", { mode: "json" }).$type<string[]>().notNull(),
    replay: text("replay", { mode: "json" }).$type<string[]>().notNull(),
    scopeId: text("scope_id"),
    runStart: utcTimestamp("run_start"),
    attemptFrom: text("attempt_from", { mode: "json" })
      .$type<Record<string, UtcDatetime>>()
      .notNull(),
    joinedAt: text("joined_at", { mode: "json" }).$type<Record<string, UtcDatetime>>().notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [index("routine_runs_workspace_updated_idx").on(t.workspaceId, t.updatedAt)]
)

export type RoutineRunRow = InferSelectModel<typeof routineRuns>
export type NewRoutineRunRow = InferInsertModel<typeof routineRuns>

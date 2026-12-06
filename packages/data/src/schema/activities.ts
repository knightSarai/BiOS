import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { z } from "zod"
import type { FieldValues } from "../domain/fields"
import type { ActivityStatus } from "../domain/status"
import type { TimerConfig } from "../domain/timer"
import { utcTimestamp } from "./helpers"

export const activityOriginSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("document"),
    documentId: z.string().min(1),
    blockId: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("activity"),
    activityId: z.string().min(1),
    blockId: z.string().nullable(),
  }),
])

export type ActivityOrigin = z.infer<typeof activityOriginSchema>

// Generated sub-activities tick themselves done when the routine moves past them.
export const GENERATED_KINDS = ["step", "gap", "lap"] as const

export const generatedKindSchema = z.enum(GENERATED_KINDS)

export type GeneratedKind = (typeof GENERATED_KINDS)[number]

export const activities = sqliteTable(
  "activities",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    areaId: text("area_id").notNull(),
    goalId: text("goal_id"),
    parentId: text("parent_id"),
    typeId: text("type_id"),
    dueDate: text("due_date"),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    status: text("status").$type<ActivityStatus>().notNull(),
    reopenStatus: text("reopen_status").$type<ActivityStatus>().notNull(),
    origin: text("origin", { mode: "json" }).$type<ActivityOrigin | null>(),
    timer: text("timer", { mode: "json" }).$type<TimerConfig | null>(),
    generated: text("generated").$type<GeneratedKind | null>(),
    series: integer("series", { mode: "boolean" }).notNull(),
    // The content head the title was last derived from.
    derivedFrom: text("derived_from"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
    completedAt: utcTimestamp("completed_at"),
  },
  (t) => [
    index("activities_workspace_updated_idx").on(t.workspaceId, t.updatedAt),
    index("activities_workspace_area_number_idx").on(t.workspaceId, t.areaId, t.number),
    index("activities_workspace_parent_idx").on(t.workspaceId, t.parentId),
    index("activities_workspace_type_idx").on(t.workspaceId, t.typeId),
    index("activities_workspace_goal_idx").on(t.workspaceId, t.goalId),
  ]
)

export type ActivityRecord = InferSelectModel<typeof activities>
export type NewActivityRecord = InferInsertModel<typeof activities>
export type ActivityRow = ActivityRecord & { fields: FieldValues }

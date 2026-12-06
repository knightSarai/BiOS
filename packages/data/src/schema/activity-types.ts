import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { StatusNames, TypeColor } from "../domain/activity-types"
import type { FieldKind, FieldOption, FieldValue } from "../domain/fields"
import type { TimerConfig } from "../domain/timer"
import { utcTimestamp } from "./helpers"

export const activityTypes = sqliteTable(
  "activity_types",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    parentId: text("parent_id"),
    name: text("name").notNull(),
    color: text("color").$type<TypeColor>().notNull(),
    icon: text("icon"),
    statusNames: text("status_names", { mode: "json" }).$type<StatusNames>().notNull(),
    timer: text("timer", { mode: "json" }).$type<TimerConfig | null>(),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [index("activity_types_workspace_idx").on(t.workspaceId)]
)

export const activityFields = sqliteTable(
  "activity_fields",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<FieldKind>().notNull(),
    options: text("options", { mode: "json" }).$type<FieldOption[]>().notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [index("activity_fields_workspace_idx").on(t.workspaceId)]
)

// Keyed by the pair, so two devices linking the same field to the same type converge on one row.
export const activityTypeFieldId = (typeId: string, fieldId: string) => `${typeId}|${fieldId}`

export const activityTypeFields = sqliteTable(
  "activity_type_fields",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    typeId: text("type_id").notNull(),
    fieldId: text("field_id").notNull(),
    sortKey: text("sort_key").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (t) => [
    index("activity_type_fields_type_idx").on(t.workspaceId, t.typeId),
    index("activity_type_fields_field_idx").on(t.workspaceId, t.fieldId),
  ]
)

// One row per value, keyed by the pair, so concurrent edits to different fields never collide.
export const activityFieldValueId = (activityId: string, fieldId: string) =>
  `${activityId}|${fieldId}`

export const activityFieldValues = sqliteTable(
  "activity_field_values",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    activityId: text("activity_id").notNull(),
    fieldId: text("field_id").notNull(),
    value: text("value", { mode: "json" }).$type<FieldValue>().notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [
    index("activity_field_values_activity_idx").on(t.workspaceId, t.activityId),
    index("activity_field_values_field_idx").on(t.workspaceId, t.fieldId),
  ]
)

export type ActivityTypeRow = InferSelectModel<typeof activityTypes>
export type NewActivityTypeRow = InferInsertModel<typeof activityTypes>
export type ActivityFieldRow = InferSelectModel<typeof activityFields>
export type NewActivityFieldRow = InferInsertModel<typeof activityFields>
export type ActivityTypeFieldRow = InferSelectModel<typeof activityTypeFields>
export type NewActivityTypeFieldRow = InferInsertModel<typeof activityTypeFields>
export type ActivityFieldValueRow = InferSelectModel<typeof activityFieldValues>
export type NewActivityFieldValueRow = InferInsertModel<typeof activityFieldValues>

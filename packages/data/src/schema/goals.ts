import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { GoalStatus } from "../domain/goals"
import { utcTimestamp } from "./helpers"

export const goals = sqliteTable(
  "goals",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    title: text("title").notNull(),
    status: text("status").$type<GoalStatus>().notNull(),
    targetMonth: text("target_month"),
    icon: text("icon"),
    description: text("description"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [index("goals_workspace_updated_idx").on(t.workspaceId, t.updatedAt)]
)

export type GoalRow = InferSelectModel<typeof goals>
export type NewGoalRow = InferInsertModel<typeof goals>

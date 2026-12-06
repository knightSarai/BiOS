import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { AreaColor } from "../domain/areas"
import { utcTimestamp } from "./helpers"

export const areas = sqliteTable(
  "areas",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    color: text("color").$type<AreaColor>().notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (t) => [
    index("areas_workspace_idx").on(t.workspaceId),
    index("areas_workspace_key_idx").on(t.workspaceId, t.key),
  ]
)

export type AreaRow = InferSelectModel<typeof areas>
export type NewAreaRow = InferInsertModel<typeof areas>

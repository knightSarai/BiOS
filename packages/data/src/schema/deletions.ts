import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { utcTimestamp } from "./helpers"

export const deletions = sqliteTable(
  "deletions",
  {
    ownerKey: text("owner_key").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    deletedAt: utcTimestamp("deleted_at").notNull(),
    mergedInto: text("merged_into"),
  },
  (t) => [index("deletions_workspace_idx").on(t.workspaceId)]
)

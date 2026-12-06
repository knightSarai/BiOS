import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { blob, index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { utcTimestamp } from "./helpers"

export const CONTENT_OWNER_KINDS = ["document", "activity"] as const

export type ContentOwnerKind = (typeof CONTENT_OWNER_KINDS)[number]

export type ContentOwner = { kind: ContentOwnerKind; id: string }

export const contentUpdates = sqliteTable(
  "content_updates",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    ownerKind: text("owner_kind").$type<ContentOwnerKind>().notNull(),
    ownerId: text("owner_id").notNull(),
    // Buffer mode passes bytes straight to the driver; typing it as Uint8Array
    // keeps Node's Buffer out of code that also runs on mobile.
    update: blob("update", { mode: "buffer" }).$type<Uint8Array>().notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (t) => [index("content_updates_owner_idx").on(t.workspaceId, t.ownerKind, t.ownerId)]
)

export type ContentUpdateRow = InferSelectModel<typeof contentUpdates>
export type NewContentUpdateRow = InferInsertModel<typeof contentUpdates>

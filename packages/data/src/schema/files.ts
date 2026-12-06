import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { FileOwnerKey, FileRefSourceKey, FileStatus } from "../domain/files"
import { utcTimestamp } from "./helpers"

export const files = sqliteTable(
  "files",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    status: text("status").$type<FileStatus>().notNull().default("pending"),
    width: integer("width"),
    height: integer("height"),
    thumbhash: text("thumbhash"),
    uploadedByUserId: text("uploaded_by_user_id").notNull(),
    orphanedAt: utcTimestamp("orphaned_at"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [
    index("files_workspace_status_updated_idx").on(t.workspaceId, t.status, t.updatedAt),
    index("files_workspace_orphaned_idx").on(t.workspaceId, t.orphanedAt),
  ]
)

export const fileLinks = sqliteTable(
  "file_links",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    fileId: text("file_id").notNull(),
    ownerKey: text("owner_key").$type<FileOwnerKey>().notNull(),
    sortKey: text("sort_key").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (t) => [
    index("file_links_workspace_owner_sort_idx").on(t.workspaceId, t.ownerKey, t.sortKey),
    index("file_links_workspace_file_idx").on(t.workspaceId, t.fileId),
  ]
)

export const fileRefs = sqliteTable(
  "file_refs",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    sourceKey: text("source_key").$type<FileRefSourceKey>().notNull(),
    fileId: text("file_id").notNull(),
    blockId: text("block_id"),
  },
  (t) => [
    index("file_refs_workspace_source_idx").on(t.workspaceId, t.sourceKey),
    index("file_refs_workspace_file_idx").on(t.workspaceId, t.fileId),
  ]
)

export type FileRow = InferSelectModel<typeof files>
export type NewFileRow = InferInsertModel<typeof files>
export type FileLinkRow = InferSelectModel<typeof fileLinks>
export type NewFileLinkRow = InferInsertModel<typeof fileLinks>
export type FileRefRow = InferSelectModel<typeof fileRefs>
export type NewFileRefRow = InferInsertModel<typeof fileRefs>

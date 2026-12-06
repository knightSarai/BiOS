import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { MentionKey } from "@knight-os/editor-core"
import type { OwnerKey } from "../domain/owners"
import { ROOT_FOLDER_ID, type FolderRole } from "../domain/tree"
import { utcTimestamp } from "./helpers"

export const folders = sqliteTable(
  "folders",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    parentId: text("parent_id").notNull().default(ROOT_FOLDER_ID),
    name: text("name").notNull(),
    sortKey: text("sort_key").notNull(),
    role: text("role").$type<FolderRole>().notNull().default("plain"),
    ownerKey: text("owner_key").$type<OwnerKey | null>(),
    followsOwner: integer("follows_owner", { mode: "boolean" }).notNull().default(false),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [
    index("folders_workspace_parent_idx").on(t.workspaceId, t.parentId),
    index("folders_workspace_owner_idx").on(t.workspaceId, t.ownerKey),
  ]
)

export const documents = sqliteTable(
  "documents",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    title: text("title").notNull().default(""),
    folderId: text("folder_id").notNull().default(ROOT_FOLDER_ID),
    sortKey: text("sort_key").notNull(),
    icon: text("icon"),
    excerpt: text("excerpt").notNull().default(""),
    // The content head the title, excerpt and mentions were last derived from.
    derivedFrom: text("derived_from"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (t) => [
    index("documents_workspace_updated_idx").on(t.workspaceId, t.updatedAt),
    index("documents_workspace_folder_idx").on(t.workspaceId, t.folderId),
  ]
)

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    documentId: text("document_id").notNull(),
    ownerKey: text("owner_key").$type<OwnerKey>().notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (t) => [
    index("attachments_workspace_document_idx").on(t.workspaceId, t.documentId),
    index("attachments_workspace_owner_idx").on(t.workspaceId, t.ownerKey),
  ]
)

export type MentionSourceKey = `${"document" | "activity"}:${string}`
export type MentionTargetKey = MentionKey

export const mentions = sqliteTable(
  "mentions",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    sourceKey: text("source_key").$type<MentionSourceKey>().notNull(),
    targetKey: text("target_key").$type<MentionTargetKey>().notNull(),
    blockId: text("block_id"),
  },
  (t) => [
    index("mentions_workspace_source_idx").on(t.workspaceId, t.sourceKey),
    index("mentions_workspace_target_idx").on(t.workspaceId, t.targetKey),
  ]
)

export const attachmentId = (documentId: string, ownerKey: OwnerKey) =>
  `${documentId}|${ownerKey}`

export const mentionId = (sourceKey: MentionSourceKey, targetKey: MentionTargetKey) =>
  `${sourceKey}>${targetKey}`

// System and entity folders have ids derived from what they hold, so two writers
// creating the same folder at once converge on one row.
export const AREAS_FOLDER_ID = "sys:areas"
export const GOALS_FOLDER_ID = "sys:goals"
export const areaActivitiesFolderId = (areaId: string) => `sys:area-activities:${areaId}`
export const ownerFolderId = (ownerKey: OwnerKey) => `owner:${ownerKey}`

export type FolderRow = InferSelectModel<typeof folders>
export type NewFolderRow = InferInsertModel<typeof folders>
export type DocumentRow = InferSelectModel<typeof documents>
export type NewDocumentRow = InferInsertModel<typeof documents>
export type AttachmentRow = InferSelectModel<typeof attachments>
export type NewAttachmentRow = InferInsertModel<typeof attachments>
export type MentionRow = InferSelectModel<typeof mentions>
export type NewMentionRow = InferInsertModel<typeof mentions>

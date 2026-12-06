import { and, asc, eq, exists, sql } from "drizzle-orm"
import type { UtcDatetime } from "@knight-os/core/datetime"
import type { DataDb } from "../db/types"
import type { OwnerKey } from "../domain/owners"
import { attachmentId, attachments, documents, type AttachmentRow } from "../schema/notebook"
import { isLiveDocument } from "./documents"

export const createAttachmentsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(attachments.workspaceId, workspaceId)

  // A hidden document hides its links too; they stay stored so Undo brings them back.
  const documentIsLive = exists(
    db
      .select({ one: sql`1` })
      .from(documents)
      .where(
        and(
          eq(documents.id, attachments.documentId),
          eq(documents.workspaceId, workspaceId),
          isLiveDocument(workspaceId)
        )
      )
  )

  const scoped = (documentId: string, ownerKey: OwnerKey) =>
    and(eq(attachments.id, attachmentId(documentId, ownerKey)), inWorkspace)

  return {
    list: (): Promise<AttachmentRow[]> =>
      db
        .select()
        .from(attachments)
        .where(and(inWorkspace, documentIsLive))
        .orderBy(asc(attachments.createdAt), asc(attachments.id)),

    forDocument: (documentId: string): Promise<AttachmentRow[]> =>
      db
        .select()
        .from(attachments)
        .where(and(inWorkspace, eq(attachments.documentId, documentId), documentIsLive))
        .orderBy(asc(attachments.createdAt), asc(attachments.id)),

    // A deleted document's links, so a restore can check who it belongs to before bringing it back.
    forDocumentIncludingDeleted: (documentId: string): Promise<AttachmentRow[]> =>
      db
        .select()
        .from(attachments)
        .where(and(inWorkspace, eq(attachments.documentId, documentId)))
        .orderBy(asc(attachments.createdAt), asc(attachments.id)),

    forOwner: (ownerKey: OwnerKey): Promise<AttachmentRow[]> =>
      db
        .select()
        .from(attachments)
        .where(and(inWorkspace, eq(attachments.ownerKey, ownerKey), documentIsLive))
        .orderBy(asc(attachments.createdAt), asc(attachments.id)),

    // Every row detachAllForOwner removes, links to binned documents included.
    forOwnerIncludingDeleted: (ownerKey: OwnerKey): Promise<AttachmentRow[]> =>
      db
        .select()
        .from(attachments)
        .where(and(inWorkspace, eq(attachments.ownerKey, ownerKey)))
        .orderBy(asc(attachments.documentId)),

    attach: async (documentId: string, ownerKey: OwnerKey, createdAt: UtcDatetime) => {
      const inserted = await db
        .insert(attachments)
        .values({
          id: attachmentId(documentId, ownerKey),
          workspaceId,
          documentId,
          ownerKey,
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: attachments.id })
      return inserted.length > 0
    },

    detach: async (documentId: string, ownerKey: OwnerKey) => {
      const removed = await db
        .delete(attachments)
        .where(scoped(documentId, ownerKey))
        .returning({ id: attachments.id })
      return removed.length > 0
    },

    detachAllForOwner: async (ownerKey: OwnerKey) => {
      const removed = await db
        .delete(attachments)
        .where(and(inWorkspace, eq(attachments.ownerKey, ownerKey)))
        .returning({ id: attachments.id })
      return removed.length
    },
  }
}

export type AttachmentsRepo = ReturnType<typeof createAttachmentsRepo>

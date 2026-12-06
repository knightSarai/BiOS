import { and, asc, eq, inArray, max } from "drizzle-orm"
import type { UtcDatetime } from "@knight-os/core/datetime"
import type { DataDb } from "../db/types"
import { fileLinkId, type FileOwnerKey } from "../domain/files"
import { fileLinks, files, type FileLinkRow, type FileRow } from "../schema/files"
import { isLiveFile } from "./files"

export type LinkedFile = { link: FileLinkRow; file: FileRow }

export const createFileLinksRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(fileLinks.workspaceId, workspaceId)

  const scoped = (fileId: string, ownerKey: FileOwnerKey) =>
    and(eq(fileLinks.id, fileLinkId(fileId, ownerKey)), inWorkspace)

  return {
    // A deleted or unfinished file hides its links; they stay stored so Undo brings them back.
    forOwner: (ownerKey: FileOwnerKey): Promise<LinkedFile[]> =>
      db
        .select({ link: fileLinks, file: files })
        .from(fileLinks)
        .innerJoin(
          files,
          and(
            eq(files.id, fileLinks.fileId),
            eq(files.workspaceId, workspaceId),
            eq(files.status, "ready"),
            isLiveFile(workspaceId)
          )
        )
        .where(and(inWorkspace, eq(fileLinks.ownerKey, ownerKey)))
        .orderBy(asc(fileLinks.sortKey), asc(fileLinks.id)),

    forFile: (fileId: string): Promise<FileLinkRow[]> =>
      db
        .select()
        .from(fileLinks)
        .where(and(inWorkspace, eq(fileLinks.fileId, fileId)))
        .orderBy(asc(fileLinks.id)),

    lastSortKey: async (ownerKey: FileOwnerKey): Promise<string | null> => {
      const [row] = await db
        .select({ sortKey: max(fileLinks.sortKey) })
        .from(fileLinks)
        .where(and(inWorkspace, eq(fileLinks.ownerKey, ownerKey)))
      return row?.sortKey ?? null
    },

    attach: async (
      fileId: string,
      ownerKey: FileOwnerKey,
      sortKey: string,
      createdAt: UtcDatetime
    ) => {
      const inserted = await db
        .insert(fileLinks)
        .values({
          id: fileLinkId(fileId, ownerKey),
          workspaceId,
          fileId,
          ownerKey,
          sortKey,
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: fileLinks.id })
      return inserted.length > 0
    },

    detach: async (fileId: string, ownerKey: FileOwnerKey) => {
      const removed = await db
        .delete(fileLinks)
        .where(scoped(fileId, ownerKey))
        .returning({ id: fileLinks.id })
      return removed.length > 0
    },

    updateSortKey: async (fileId: string, ownerKey: FileOwnerKey, sortKey: string) => {
      const updated = await db
        .update(fileLinks)
        .set({ sortKey })
        .where(scoped(fileId, ownerKey))
        .returning({ id: fileLinks.id })
      return updated.length > 0
    },

    deleteAllForFiles: async (fileIds: readonly string[]) => {
      if (fileIds.length === 0) return 0
      const removed = await db
        .delete(fileLinks)
        .where(and(inWorkspace, inArray(fileLinks.fileId, [...fileIds])))
        .returning({ id: fileLinks.id })
      return removed.length
    },
  }
}

export type FileLinksRepo = ReturnType<typeof createFileLinksRepo>

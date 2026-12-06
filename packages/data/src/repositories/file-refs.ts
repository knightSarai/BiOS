import { and, asc, eq, inArray } from "drizzle-orm"
import type { DataDb } from "../db/types"
import { fileRefId, type FileRefSourceKey } from "../domain/files"
import { fileRefs, type FileRefRow, type NewFileRefRow } from "../schema/files"
import { isLiveFileRefSource } from "./files"

export type FileRefTarget = {
  fileId: string
  blockId: string | null
}

const sameRows = (
  stored: readonly Pick<FileRefRow, "fileId" | "blockId">[],
  next: readonly FileRefTarget[]
) => {
  if (stored.length !== next.length) return false
  const byFile = new Map(stored.map((row) => [row.fileId, row.blockId]))
  return next.every(
    (target) => byFile.has(target.fileId) && byFile.get(target.fileId) === target.blockId
  )
}

export const createFileRefsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(fileRefs.workspaceId, workspaceId)
  const ofSource = (sourceKey: FileRefSourceKey) =>
    and(inWorkspace, eq(fileRefs.sourceKey, sourceKey))

  const listForSource = (sourceKey: FileRefSourceKey): Promise<FileRefRow[]> =>
    db.select().from(fileRefs).where(ofSource(sourceKey)).orderBy(asc(fileRefs.id))

  return {
    listForSource,

    // Content saves send every file block in the source, so the old set is replaced, not merged.
    replaceForSource: async (sourceKey: FileRefSourceKey, targets: readonly FileRefTarget[]) => {
      const unique = [...new Map(targets.map((target) => [target.fileId, target])).values()]
      if (sameRows(await listForSource(sourceKey), unique)) return false
      await db.delete(fileRefs).where(ofSource(sourceKey))
      if (unique.length > 0) {
        await db.insert(fileRefs).values(
          unique.map((target) => ({
            id: fileRefId(sourceKey, target.fileId),
            workspaceId,
            sourceKey,
            fileId: target.fileId,
            blockId: target.blockId,
          }))
        )
      }
      return true
    },

    // A deleted source drops out of backlinks; its rows stay so Undo brings them back.
    backlinksTo: (fileId: string): Promise<FileRefRow[]> =>
      db
        .select()
        .from(fileRefs)
        .where(
          and(inWorkspace, eq(fileRefs.fileId, fileId), isLiveFileRefSource(db, workspaceId))
        )
        .orderBy(asc(fileRefs.id)),

    insertMany: async (rows: readonly Omit<NewFileRefRow, "workspaceId">[]) => {
      if (rows.length === 0) return 0
      const inserted = await db
        .insert(fileRefs)
        .values(rows.map((row) => ({ ...row, workspaceId })))
        .onConflictDoNothing()
        .returning({ id: fileRefs.id })
      return inserted.length
    },

    deleteAllForFiles: async (fileIds: readonly string[]) => {
      if (fileIds.length === 0) return 0
      const removed = await db
        .delete(fileRefs)
        .where(and(inWorkspace, inArray(fileRefs.fileId, [...fileIds])))
        .returning({ id: fileRefs.id })
      return removed.length
    },
  }
}

export type FileRefsRepo = ReturnType<typeof createFileRefsRepo>

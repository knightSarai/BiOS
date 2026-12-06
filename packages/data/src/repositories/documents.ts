import { and, asc, desc, eq, inArray, max, type SQL } from "drizzle-orm"
import type { SQLiteColumn } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import { documents, type DocumentRow, type NewDocumentRow } from "../schema/notebook"
import { isLiveFolder } from "./folders"

export type DocumentChanges = Partial<
  Pick<NewDocumentRow, "title" | "folderId" | "sortKey" | "icon" | "excerpt" | "derivedFrom">
> &
  Pick<NewDocumentRow, "updatedAt">

export type DocumentDerivedChanges = {
  title: string
  excerpt: string
  derivedFrom: string | null
  updatedAt?: UtcDatetime
}

// Live means the document carries no deletion marker and no folder above it does either.
// A document at the top of the notebook has no folder row, so the folder walk finds nothing.
export const isLiveDocument = (
  workspaceId: string,
  idColumn: SQLiteColumn | SQL = documents.id,
  folderIdColumn: SQLiteColumn | SQL = documents.folderId
) =>
  and(isNotDeleted("document", idColumn, workspaceId), isLiveFolder(workspaceId, folderIdColumn))!

export const createDocumentsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(documents.workspaceId, workspaceId)
  const active = and(inWorkspace, isLiveDocument(workspaceId))

  const selectActive = (where?: SQL) => db.select().from(documents).where(and(active, where))

  const byIdIncludingDeleted = async (id: string): Promise<DocumentRow | null> => {
    const [row] = await db
      .select()
      .from(documents)
      .where(and(eq(documents.id, id), inWorkspace))
      .limit(1)
    return row ?? null
  }

  return {
    list: (): Promise<DocumentRow[]> =>
      selectActive().orderBy(desc(documents.updatedAt), desc(documents.id)),

    byId: async (id: string): Promise<DocumentRow | null> => {
      const [row] = await selectActive(eq(documents.id, id)).limit(1)
      return row ?? null
    },

    inFolder: (folderId: string): Promise<DocumentRow[]> =>
      selectActive(eq(documents.folderId, folderId)).orderBy(
        asc(documents.sortKey),
        asc(documents.id)
      ),

    inFolders: async (folderIds: readonly string[]): Promise<DocumentRow[]> => {
      if (folderIds.length === 0) return []
      return selectActive(inArray(documents.folderId, [...folderIds])).orderBy(
        asc(documents.sortKey),
        asc(documents.id)
      )
    },

    lastSortKey: async (folderId: string) => {
      const [row] = await db
        .select({ last: max(documents.sortKey) })
        .from(documents)
        .where(and(active, eq(documents.folderId, folderId)))
      return row?.last ?? null
    },

    byIdIncludingDeleted,

    existsIncludingDeleted: async (id: string) => (await byIdIncludingDeleted(id)) !== null,

    directInFolderIncludingDeleted: (folderId: string): Promise<DocumentRow[]> =>
      db
        .select()
        .from(documents)
        .where(and(inWorkspace, eq(documents.folderId, folderId)))
        .orderBy(asc(documents.sortKey), asc(documents.id)),

    insert: async (row: Omit<NewDocumentRow, "workspaceId">): Promise<DocumentRow> => {
      const [inserted] = await db
        .insert(documents)
        .values({ ...row, workspaceId })
        .returning()
      return inserted!
    },

    update: async (id: string, changes: DocumentChanges): Promise<DocumentRow | null> => {
      const [row] = await db
        .update(documents)
        .set(changes)
        .where(and(eq(documents.id, id), active))
        .returning()
      return row ?? null
    },

    // Repairing stale fields on read leaves updatedAt alone; only a local edit moves it.
    updateDerived: async (id: string, changes: DocumentDerivedChanges) => {
      const changed = await db
        .update(documents)
        .set({
          title: changes.title,
          excerpt: changes.excerpt,
          derivedFrom: changes.derivedFrom,
          ...(changes.updatedAt === undefined ? {} : { updatedAt: changes.updatedAt }),
        })
        .where(and(eq(documents.id, id), active))
        .returning({ id: documents.id })
      return changed.length > 0
    },

    // Moves the marker only while it still names the content it was derived from; updatedAt stays.
    advanceDerivedFrom: async (id: string, fromHead: string, toHead: string) => {
      const changed = await db
        .update(documents)
        .set({ derivedFrom: toHead })
        .where(and(eq(documents.id, id), eq(documents.derivedFrom, fromHead), active))
        .returning({ id: documents.id })
      return changed.length > 0
    },
  }
}

export type DocumentsRepo = ReturnType<typeof createDocumentsRepo>

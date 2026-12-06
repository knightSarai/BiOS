import { and, asc, eq, max, type SQL } from "drizzle-orm"
import type { SQLiteColumn } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { hasNoDeletedAncestor } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import type { OwnerKey } from "../domain/owners"
import { deletions } from "../schema/deletions"
import { deletionKey, uuidV7 } from "../schema/helpers"
import { documents, folders, type FolderRow, type NewFolderRow } from "../schema/notebook"

export type FolderChanges = Partial<
  Pick<NewFolderRow, "parentId" | "name" | "sortKey" | "role" | "ownerKey" | "followsOwner">
> &
  Pick<NewFolderRow, "updatedAt">

// Live means neither the folder nor any folder above it carries a deletion marker.
export const isLiveFolder = (workspaceId: string, start: SQLiteColumn | SQL = folders.id) =>
  hasNoDeletedAncestor({
    kind: "folder",
    table: folders,
    id: folders.id,
    parentId: folders.parentId,
    workspaceIdColumn: folders.workspaceId,
    workspaceId,
    start,
  })

export const createFoldersRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(folders.workspaceId, workspaceId)
  const active = and(inWorkspace, isLiveFolder(workspaceId))

  const selectActive = (where?: SQL) => db.select().from(folders).where(and(active, where))

  const byIdIncludingDeleted = async (id: string): Promise<FolderRow | null> => {
    const [row] = await db
      .select()
      .from(folders)
      .where(and(eq(folders.id, id), inWorkspace))
      .limit(1)
    return row ?? null
  }

  // Moves a folder to a new id along with everything that points at it, hidden rows too,
  // so Undo of something deleted inside it still lands in the right place. Run it in a
  // transaction: the copy, the repointing and the removal belong together.
  const rekeyId = async (oldId: string, newId: string, changes: FolderChanges) => {
    const old = await byIdIncludingDeleted(oldId)
    if (!old) return null
    const [inserted] = await db
      .insert(folders)
      .values({ ...old, ...changes, id: newId, workspaceId })
      .returning()
    await db
      .update(folders)
      .set({ parentId: newId })
      .where(and(inWorkspace, eq(folders.parentId, oldId)))
    await db
      .update(documents)
      .set({ folderId: newId })
      .where(and(eq(documents.workspaceId, workspaceId), eq(documents.folderId, oldId)))
    const markers = await db
      .delete(deletions)
      .where(
        and(
          eq(deletions.ownerKey, deletionKey("folder", oldId)),
          eq(deletions.workspaceId, workspaceId)
        )
      )
      .returning()
    for (const marker of markers) {
      await db.insert(deletions).values({ ...marker, ownerKey: deletionKey("folder", newId) })
    }
    await db.delete(folders).where(and(eq(folders.id, oldId), inWorkspace))
    return inserted!
  }

  return {
    list: (): Promise<FolderRow[]> => selectActive().orderBy(asc(folders.sortKey), asc(folders.id)),

    byId: async (id: string): Promise<FolderRow | null> => {
      const [row] = await selectActive(eq(folders.id, id)).limit(1)
      return row ?? null
    },

    children: (parentId: string): Promise<FolderRow[]> =>
      selectActive(eq(folders.parentId, parentId)).orderBy(asc(folders.sortKey), asc(folders.id)),

    byOwner: async (ownerKey: OwnerKey): Promise<FolderRow | null> => {
      const [row] = await selectActive(eq(folders.ownerKey, ownerKey))
        .orderBy(asc(folders.createdAt), asc(folders.id))
        .limit(1)
      return row ?? null
    },

    lastSortKey: async (parentId: string) => {
      const [row] = await db
        .select({ last: max(folders.sortKey) })
        .from(folders)
        .where(and(active, eq(folders.parentId, parentId)))
      return row?.last ?? null
    },

    byIdIncludingDeleted,

    existsIncludingDeleted: async (id: string) => (await byIdIncludingDeleted(id)) !== null,

    directChildrenIncludingDeleted: (parentId: string): Promise<FolderRow[]> =>
      db
        .select()
        .from(folders)
        .where(and(inWorkspace, eq(folders.parentId, parentId)))
        .orderBy(asc(folders.sortKey), asc(folders.id)),

    insert: async (row: Omit<NewFolderRow, "workspaceId">): Promise<FolderRow> => {
      const [inserted] = await db
        .insert(folders)
        .values({ ...row, workspaceId })
        .returning()
      return inserted!
    },

    update: async (id: string, changes: FolderChanges): Promise<FolderRow | null> => {
      const [row] = await db
        .update(folders)
        .set(changes)
        .where(and(eq(folders.id, id), active))
        .returning()
      return row ?? null
    },

    updateIncludingDeleted: async (id: string, changes: FolderChanges): Promise<FolderRow | null> => {
      const [row] = await db
        .update(folders)
        .set(changes)
        .where(and(eq(folders.id, id), inWorkspace))
        .returning()
      return row ?? null
    },

    rekeyId,

    // Its entity is gone, so it becomes an ordinary folder under a fresh id, leaving the
    // derived id free should the entity come back. Run it in a transaction.
    release: async (id: string, updatedAt: UtcDatetime) => {
      const newId = uuidV7()
      const released = await rekeyId(id, newId, {
        role: "plain",
        ownerKey: null,
        followsOwner: false,
        updatedAt,
      })
      return released ? newId : null
    },
  }
}

export type FoldersRepo = ReturnType<typeof createFoldersRepo>

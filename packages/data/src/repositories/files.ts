import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import type { SQLiteColumn } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import type { FileOwnerKind } from "../domain/files"
import { activities } from "../schema/activities"
import { areas } from "../schema/areas"
import { deletions } from "../schema/deletions"
import { fileLinks, fileRefs, files, type FileRow, type NewFileRow } from "../schema/files"
import { goals } from "../schema/goals"
import { deletionKey } from "../schema/helpers"
import { documents } from "../schema/notebook"
import { isLiveActivity } from "./activities"
import { isLiveDocument } from "./documents"

export type FileReadyChanges = Pick<NewFileRow, "mimeType" | "sizeBytes" | "updatedAt"> &
  Partial<Pick<NewFileRow, "width" | "height" | "thumbhash">>

export const isLiveFile = (workspaceId: string, idColumn: SQLiteColumn | SQL = files.id) =>
  isNotDeleted("file", idColumn, workspaceId)

const keyHasKind = (key: SQLiteColumn, kind: FileOwnerKind) =>
  sql`substr(${key}, 1, ${kind.length + 1}) = ${`${kind}:`}`

const idInKey = (key: SQLiteColumn, kind: FileOwnerKind) =>
  sql`substr(${key}, ${kind.length + 2})`

const liveEntityExists = (
  db: DataDb,
  workspaceId: string,
  key: SQLiteColumn,
  kind: FileOwnerKind
) => {
  const id = idInKey(key, kind)
  const one = { one: sql`1` }
  switch (kind) {
    case "activity":
      return exists(
        db
          .select(one)
          .from(activities)
          .where(
            and(
              eq(activities.id, id),
              eq(activities.workspaceId, workspaceId),
              isLiveActivity(workspaceId)
            )
          )
      )
    case "document":
      return exists(
        db
          .select(one)
          .from(documents)
          .where(
            and(
              eq(documents.id, id),
              eq(documents.workspaceId, workspaceId),
              isLiveDocument(workspaceId)
            )
          )
      )
    case "goal":
      return exists(
        db
          .select(one)
          .from(goals)
          .where(
            and(
              eq(goals.id, id),
              eq(goals.workspaceId, workspaceId),
              isNotDeleted("goal", goals.id, workspaceId)
            )
          )
      )
    case "area":
      return exists(
        db
          .select(one)
          .from(areas)
          .where(
            and(
              eq(areas.id, id),
              eq(areas.workspaceId, workspaceId),
              isNotDeleted("area", areas.id, workspaceId)
            )
          )
      )
  }
}

const liveKeyOf = (
  db: DataDb,
  workspaceId: string,
  key: SQLiteColumn,
  kinds: readonly FileOwnerKind[]
) =>
  or(
    ...kinds.map((kind) =>
      and(keyHasKind(key, kind), liveEntityExists(db, workspaceId, key, kind))
    )
  )!

// A link or ref whose owner is soft-deleted stays stored for Undo but stops counting as live.
export const isLiveFileLinkOwner = (
  db: DataDb,
  workspaceId: string,
  key: SQLiteColumn = fileLinks.ownerKey
) => liveKeyOf(db, workspaceId, key, ["activity", "document", "goal", "area"])

export const isLiveFileRefSource = (
  db: DataDb,
  workspaceId: string,
  key: SQLiteColumn = fileRefs.sourceKey
) => liveKeyOf(db, workspaceId, key, ["document", "activity"])

export const createFilesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(files.workspaceId, workspaceId)
  const live = and(inWorkspace, isLiveFile(workspaceId))
  const liveReady = and(live, eq(files.status, "ready"))

  const hasLiveReference = or(
    exists(
      db
        .select({ one: sql`1` })
        .from(fileLinks)
        .where(
          and(
            eq(fileLinks.fileId, files.id),
            eq(fileLinks.workspaceId, workspaceId),
            isLiveFileLinkOwner(db, workspaceId)
          )
        )
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(fileRefs)
        .where(
          and(
            eq(fileRefs.fileId, files.id),
            eq(fileRefs.workspaceId, workspaceId),
            isLiveFileRefSource(db, workspaceId)
          )
        )
    )
  )!

  const first = async (where: SQL | undefined): Promise<FileRow | null> => {
    const [row] = await db.select().from(files).where(where).limit(1)
    return row ?? null
  }

  return {
    byId: (id: string) => first(and(eq(files.id, id), live)),

    byIdReady: (id: string) => first(and(eq(files.id, id), liveReady)),

    byIdIncludingDeleted: (id: string) => first(and(eq(files.id, id), inWorkspace)),

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    listReadyByIds: async (ids: readonly string[]): Promise<FileRow[]> => {
      if (ids.length === 0) return []
      return db
        .select()
        .from(files)
        .where(and(inArray(files.id, [...ids]), liveReady))
    },

    insert: async (row: Omit<NewFileRow, "workspaceId">): Promise<FileRow> => {
      const [inserted] = await db
        .insert(files)
        .values({ ...row, workspaceId })
        .returning()
      return inserted!
    },

    markReady: async (id: string, changes: FileReadyChanges): Promise<FileRow | null> => {
      const [row] = await db
        .update(files)
        .set({ ...changes, status: "ready", orphanedAt: null })
        .where(and(eq(files.id, id), live, eq(files.status, "pending")))
        .returning()
      return row ?? null
    },

    setOrphanedAt: async (ids: readonly string[], orphanedAt: UtcDatetime) => {
      if (ids.length === 0) return 0
      const updated = await db
        .update(files)
        .set({ orphanedAt })
        .where(and(inArray(files.id, [...ids]), inWorkspace, isNull(files.orphanedAt)))
        .returning({ id: files.id })
      return updated.length
    },

    clearOrphanedAt: async (ids: readonly string[]) => {
      if (ids.length === 0) return 0
      const updated = await db
        .update(files)
        .set({ orphanedAt: null })
        .where(and(inArray(files.id, [...ids]), inWorkspace, isNotNull(files.orphanedAt)))
        .returning({ id: files.id })
      return updated.length
    },

    hardDelete: async (ids: readonly string[]) => {
      if (ids.length === 0) return 0
      const removed = await db
        .delete(files)
        .where(and(inArray(files.id, [...ids]), inWorkspace))
        .returning({ id: files.id })
      await db
        .delete(deletions)
        .where(
          and(
            inArray(
              deletions.ownerKey,
              ids.map((id) => deletionKey("file", id))
            ),
            eq(deletions.workspaceId, workspaceId)
          )
        )
      return removed.length
    },

    listExpiredPending: (cutoff: UtcDatetime): Promise<FileRow[]> =>
      db
        .select()
        .from(files)
        .where(and(inWorkspace, eq(files.status, "pending"), lt(files.createdAt, cutoff))),

    listUnreferencedReady: (): Promise<FileRow[]> =>
      db
        .select()
        .from(files)
        .where(and(liveReady, isNull(files.orphanedAt), not(hasLiveReference))),

    listReferencedOrphans: (): Promise<FileRow[]> =>
      db
        .select()
        .from(files)
        .where(and(liveReady, isNotNull(files.orphanedAt), hasLiveReference)),

    listPurgeable: (cutoff: UtcDatetime): Promise<FileRow[]> =>
      db
        .select()
        .from(files)
        .where(
          and(
            inWorkspace,
            or(
              and(isNotNull(files.orphanedAt), lt(files.orphanedAt, cutoff), not(hasLiveReference)),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(deletions)
                  .where(
                    and(
                      eq(deletions.ownerKey, sql`${"file:"} || ${files.id}`),
                      eq(deletions.workspaceId, workspaceId),
                      lt(deletions.deletedAt, cutoff)
                    )
                  )
              )
            )
          )
        ),
  }
}

export type FilesRepo = ReturnType<typeof createFilesRepo>

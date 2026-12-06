import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import type { SQLiteColumn } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import { parseFileOwnerKey, type FileOwnerKey, type FileOwnerKind } from "../domain/files"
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

const liveEntityQuery = (
  db: DataDb,
  workspaceId: string,
  kind: FileOwnerKind,
  id: SQL | string
) => {
  const one = { one: sql`1` }
  switch (kind) {
    case "activity":
      return db
        .select(one)
        .from(activities)
        .where(
          and(
            eq(activities.id, id),
            eq(activities.workspaceId, workspaceId),
            isLiveActivity(workspaceId)
          )
        )
    case "document":
      return db
        .select(one)
        .from(documents)
        .where(
          and(
            eq(documents.id, id),
            eq(documents.workspaceId, workspaceId),
            isLiveDocument(workspaceId)
          )
        )
    case "goal":
      return db
        .select(one)
        .from(goals)
        .where(
          and(
            eq(goals.id, id),
            eq(goals.workspaceId, workspaceId),
            isNotDeleted("goal", goals.id, workspaceId)
          )
        )
    case "area":
      return db
        .select(one)
        .from(areas)
        .where(
          and(
            eq(areas.id, id),
            eq(areas.workspaceId, workspaceId),
            isNotDeleted("area", areas.id, workspaceId)
          )
        )
  }
}

const liveEntityExists = (
  db: DataDb,
  workspaceId: string,
  key: SQLiteColumn,
  kind: FileOwnerKind
) => exists(liveEntityQuery(db, workspaceId, kind, idInKey(key, kind)))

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

// SQLite caps bound parameters per statement, so id lists go in slices.
const ID_CHUNK_SIZE = 100

const chunksOf = <T>(items: readonly T[], size = ID_CHUNK_SIZE) => {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

export const createFilesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(files.workspaceId, workspaceId)
  const notPurging = ne(files.status, "purging")
  const live = and(inWorkspace, notPurging, isLiveFile(workspaceId))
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

  const deletedBefore = (cutoff: UtcDatetime) =>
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

  const first = async (where: SQL | undefined): Promise<FileRow | null> => {
    const [row] = await db.select().from(files).where(where).limit(1)
    return row ?? null
  }

  const updateEachChunk = async (
    ids: readonly string[],
    update: (chunk: string[]) => Promise<readonly unknown[]>
  ) => {
    let total = 0
    for (const chunk of chunksOf(ids)) total += (await update(chunk)).length
    return total
  }

  return {
    // Pending rows count, so a collaborator sees an upload in progress; purging rows never do.
    byId: (id: string) => first(and(eq(files.id, id), live)),

    byIdReady: (id: string) => first(and(eq(files.id, id), liveReady)),

    // Pinning the storage key and creation time keeps a slow finalize from touching a replacement row that took the id.
    byIdReadyForKey: (id: string, storageKey: string, createdAt?: UtcDatetime) =>
      first(
        and(
          eq(files.id, id),
          eq(files.storageKey, storageKey),
          ...(createdAt ? [eq(files.createdAt, createdAt)] : []),
          liveReady
        )
      ),

    byIdIncludingDeleted: (id: string) =>
      first(and(eq(files.id, id), inWorkspace, notPurging)),

    // A purging row still holds its id, so the id is never reused while its blob goes away.
    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    listLiveByIds: async (ids: readonly string[]): Promise<FileRow[]> => {
      const rows: FileRow[] = []
      for (const chunk of chunksOf(ids)) {
        rows.push(
          ...(await db
            .select()
            .from(files)
            .where(and(inArray(files.id, chunk), live)))
        )
      }
      return rows
    },

    purgingIdsAmong: async (ids: readonly string[]): Promise<Set<string>> => {
      const purging = new Set<string>()
      for (const chunk of chunksOf([...new Set(ids)])) {
        const rows = await db
          .select({ id: files.id })
          .from(files)
          .where(and(inArray(files.id, chunk), inWorkspace, eq(files.status, "purging")))
        for (const row of rows) purging.add(row.id)
      }
      return purging
    },

    isLiveOwner: async (ownerKey: FileOwnerKey) => {
      const owner = parseFileOwnerKey(ownerKey)
      if (!owner) return false
      const rows = await liveEntityQuery(db, workspaceId, owner.kind, owner.id).limit(1)
      return rows.length > 0
    },

    insert: async (row: Omit<NewFileRow, "workspaceId">): Promise<FileRow> => {
      const [inserted] = await db
        .insert(files)
        .values({ ...row, workspaceId })
        .returning()
      return inserted!
    },

    refreshPending: async (
      id: string,
      changes: Pick<NewFileRow, "filename" | "mimeType" | "updatedAt">
    ): Promise<FileRow | null> => {
      const [row] = await db
        .update(files)
        .set(changes)
        .where(and(eq(files.id, id), live, eq(files.status, "pending")))
        .returning()
      return row ?? null
    },

    markReady: async (
      id: string,
      storageKey: string,
      changes: FileReadyChanges,
      expectedCreatedAt?: UtcDatetime
    ): Promise<FileRow | null> => {
      const [row] = await db
        .update(files)
        .set({ ...changes, status: "ready", orphanedAt: null })
        .where(
          and(
            eq(files.id, id),
            eq(files.storageKey, storageKey),
            ...(expectedCreatedAt ? [eq(files.createdAt, expectedCreatedAt)] : []),
            live,
            eq(files.status, "pending")
          )
        )
        .returning()
      return row ?? null
    },

    clearOrphanedAt: (ids: readonly string[]) =>
      updateEachChunk(ids, (chunk) =>
        db
          .update(files)
          .set({ orphanedAt: null })
          .where(
            and(inArray(files.id, chunk), inWorkspace, notPurging, isNotNull(files.orphanedAt))
          )
          .returning({ id: files.id })
      ),

    clearReferencedOrphans: async () =>
      (
        await db
          .update(files)
          .set({ orphanedAt: null })
          .where(and(liveReady, isNotNull(files.orphanedAt), hasLiveReference))
          .returning({ id: files.id })
      ).length,

    markUnreferencedOrphans: async (orphanedAt: UtcDatetime) =>
      (
        await db
          .update(files)
          .set({ orphanedAt })
          .where(and(liveReady, isNull(files.orphanedAt), not(hasLiveReference)))
          .returning({ id: files.id })
      ).length,

    // Claiming flips the row out of every read in one statement, so nothing can attach,
    // finalize or restore it once GC has decided to delete its blob.
    claimExpiredPending: async (cutoff: UtcDatetime, claimedAt: UtcDatetime, limit: number) =>
      (
        await db
          .update(files)
          .set({ status: "purging", updatedAt: claimedAt })
          .where(
            inArray(
              files.id,
              db
                .select({ id: files.id })
                .from(files)
                .where(and(inWorkspace, eq(files.status, "pending"), lt(files.updatedAt, cutoff)))
                .orderBy(asc(files.id))
                .limit(limit)
            )
          )
          .returning({ id: files.id })
      ).map((row) => row.id),

    claimPurgeable: async (graceCutoff: UtcDatetime, claimedAt: UtcDatetime, limit: number) =>
      (
        await db
          .update(files)
          .set({ status: "purging", updatedAt: claimedAt })
          .where(
            inArray(
              files.id,
              db
                .select({ id: files.id })
                .from(files)
                .where(
                  and(
                    inWorkspace,
                    eq(files.status, "ready"),
                    or(
                      and(
                        isNotNull(files.orphanedAt),
                        lt(files.orphanedAt, graceCutoff),
                        not(hasLiveReference)
                      ),
                      deletedBefore(graceCutoff)
                    )
                  )
                )
                .orderBy(asc(files.id))
                .limit(limit)
            )
          )
          .returning({ id: files.id })
      ).map((row) => row.id),

    listPurging: (afterId: string | null, limit: number): Promise<FileRow[]> =>
      db
        .select()
        .from(files)
        .where(
          and(
            inWorkspace,
            eq(files.status, "purging"),
            afterId === null ? undefined : gt(files.id, afterId)
          )
        )
        .orderBy(asc(files.id))
        .limit(limit),

    // A claim stamps updatedAt, so matching it too means a late GC run removes only the row it
    // claimed, never a newer row that took the same id and key after the claimed one was purged.
    hardDeletePurging: async (
      rows: readonly Pick<FileRow, "id" | "storageKey" | "updatedAt">[]
    ): Promise<string[]> => {
      const removed: string[] = []
      for (const chunk of chunksOf(rows, ID_CHUNK_SIZE / 2)) {
        const ids = (
          await db
            .delete(files)
            .where(
              and(
                inWorkspace,
                eq(files.status, "purging"),
                or(
                  ...chunk.map((row) =>
                    and(
                      eq(files.id, row.id),
                      eq(files.storageKey, row.storageKey),
                      eq(files.updatedAt, row.updatedAt)
                    )
                  )
                )
              )
            )
            .returning({ id: files.id })
        ).map((row) => row.id)
        if (ids.length === 0) continue
        await db.delete(deletions).where(
          and(
            inArray(
              deletions.ownerKey,
              ids.map((id) => deletionKey("file", id))
            ),
            eq(deletions.workspaceId, workspaceId)
          )
        )
        removed.push(...ids)
      }
      return removed
    },
  }
}

export type FilesRepo = ReturnType<typeof createFilesRepo>

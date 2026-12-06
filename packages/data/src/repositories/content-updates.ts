import { and, asc, count, eq, inArray, max, sql } from "drizzle-orm"
import type { UtcDatetime } from "@knight-os/core/datetime"
import type { DataDb } from "../db/types"
import {
  contentUpdates,
  type ContentOwner,
  type NewContentUpdateRow,
} from "../schema/content-updates"

export type NewContentUpdate = Omit<NewContentUpdateRow, "workspaceId">

export const createContentUpdatesRepo = (db: DataDb, workspaceId: string) => {
  const ofOwner = (owner: ContentOwner) =>
    and(
      eq(contentUpdates.workspaceId, workspaceId),
      eq(contentUpdates.ownerKind, owner.kind),
      eq(contentUpdates.ownerId, owner.id)
    )

  return {
    listIds: async (owner: ContentOwner) => {
      const rows = await db
        .select({ id: contentUpdates.id })
        .from(contentUpdates)
        .where(ofOwner(owner))
        .orderBy(asc(contentUpdates.id))
      return rows.map((row) => row.id)
    },

    list: async (owner: ContentOwner) => {
      const rows = await db
        .select({
          id: contentUpdates.id,
          update: contentUpdates.update,
          createdAt: contentUpdates.createdAt,
        })
        .from(contentUpdates)
        .where(ofOwner(owner))
        .orderBy(asc(contentUpdates.id))
      // Drivers hand back their own byte containers (Buffer on Node).
      return rows.map((row) => ({ ...row, update: new Uint8Array(row.update) }))
    },

    append: async (row: NewContentUpdate) => {
      const inserted = await db
        .insert(contentUpdates)
        .values({ ...row, workspaceId })
        .onConflictDoNothing()
        .returning({ id: contentUpdates.id })
      return inserted.length > 0
    },

    appendMany: async (rows: readonly NewContentUpdate[]) => {
      if (rows.length === 0) return 0
      const inserted = await db
        .insert(contentUpdates)
        .values(rows.map((row) => ({ ...row, workspaceId })))
        .onConflictDoNothing()
        .returning({ id: contentUpdates.id })
      return inserted.length
    },

    // Owners with one row are never candidates, so a single oversized row is not re-merged forever.
    listCompactableOwners: async (options: {
      minRowCount: number
      minTotalBytes: number
      olderThan: UtcDatetime
    }) => {
      const rowCount = count()
      const totalBytes = sql<number>`coalesce(sum(length(${contentUpdates.update})), 0)`.mapWith(
        Number
      )
      const latestCreatedAt = max(contentUpdates.createdAt)
      const rows = await db
        .select({
          ownerKind: contentUpdates.ownerKind,
          ownerId: contentUpdates.ownerId,
          rowCount,
          totalBytes,
          latestCreatedAt,
        })
        .from(contentUpdates)
        .where(eq(contentUpdates.workspaceId, workspaceId))
        .groupBy(contentUpdates.ownerKind, contentUpdates.ownerId)
        .having(
          and(
            sql`${rowCount} >= 2`,
            sql`(${rowCount} > ${options.minRowCount} or ${totalBytes} > ${options.minTotalBytes})`,
            sql`${latestCreatedAt} <= ${options.olderThan}`
          )
        )
        .orderBy(asc(contentUpdates.ownerKind), asc(contentUpdates.ownerId))
      return rows.map((row) => ({
        owner: { kind: row.ownerKind, id: row.ownerId } satisfies ContentOwner,
        rowCount: row.rowCount,
        totalBytes: row.totalBytes,
        latestCreatedAt: row.latestCreatedAt!,
      }))
    },

    deleteByIds: async (owner: ContentOwner, ids: readonly string[]) => {
      if (ids.length === 0) return 0
      const removed = await db
        .delete(contentUpdates)
        .where(and(ofOwner(owner), inArray(contentUpdates.id, [...ids])))
        .returning({ id: contentUpdates.id })
      return removed.length
    },
  }
}

export type ContentUpdatesRepo = ReturnType<typeof createContentUpdatesRepo>

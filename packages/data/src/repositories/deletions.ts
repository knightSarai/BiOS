import { and, eq } from "drizzle-orm"
import type { UtcDatetime } from "@knight-os/core/datetime"
import type { DataDb } from "../db/types"
import { deletions } from "../schema/deletions"

export const createDeletionsRepo = (db: DataDb, workspaceId: string) => {
  const scoped = (ownerKey: string) =>
    and(eq(deletions.ownerKey, ownerKey), eq(deletions.workspaceId, workspaceId))

  return {
    mark: async (ownerKey: string, deletedAt: UtcDatetime, mergedInto: string | null = null) => {
      const inserted = await db
        .insert(deletions)
        .values({ ownerKey, workspaceId, deletedAt, mergedInto })
        .onConflictDoNothing()
        .returning({ ownerKey: deletions.ownerKey })
      return inserted.length > 0
    },

    unmark: async (ownerKey: string) => {
      const removed = await db
        .delete(deletions)
        .where(scoped(ownerKey))
        .returning({ ownerKey: deletions.ownerKey })
      return removed.length > 0
    },

    has: async (ownerKey: string) => {
      const [row] = await db
        .select({ ownerKey: deletions.ownerKey })
        .from(deletions)
        .where(scoped(ownerKey))
        .limit(1)
      return row !== undefined
    },
  }
}

export type DeletionsRepo = ReturnType<typeof createDeletionsRepo>

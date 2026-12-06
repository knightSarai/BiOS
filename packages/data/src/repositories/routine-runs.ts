import { and, desc, eq, sql } from "drizzle-orm"
import type { DataDb } from "../db/types"
import { routineRuns, type RoutineRunRow } from "../schema/routine-runs"
import { isLiveActivity } from "./activities"

const excluded = (column: { name: string }) => sql`excluded.${sql.identifier(column.name)}`

export const createRoutineRunsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(routineRuns.workspaceId, workspaceId)
  const active = and(inWorkspace, isLiveActivity(workspaceId, routineRuns.id))

  return {
    listRecent: (limit: number, offset = 0): Promise<RoutineRunRow[]> =>
      db
        .select()
        .from(routineRuns)
        .where(active)
        .orderBy(desc(routineRuns.updatedAt), desc(routineRuns.id))
        .limit(limit)
        .offset(offset),

    byId: async (id: string): Promise<RoutineRunRow | null> => {
      const [row] = await db
        .select()
        .from(routineRuns)
        .where(and(eq(routineRuns.id, id), active))
        .limit(1)
      return row ?? null
    },

    // A run hidden with its deleted routine, read so Undo can tidy it.
    byIdIncludingDeleted: async (id: string): Promise<RoutineRunRow | null> => {
      const [row] = await db
        .select()
        .from(routineRuns)
        .where(and(eq(routineRuns.id, id), inWorkspace))
        .limit(1)
      return row ?? null
    },

    upsert: async (row: Omit<RoutineRunRow, "workspaceId">) => {
      const written = await db
        .insert(routineRuns)
        .values({ ...row, workspaceId })
        .onConflictDoUpdate({
          target: routineRuns.id,
          set: {
            cursor: excluded(routineRuns.cursor),
            passed: excluded(routineRuns.passed),
            replay: excluded(routineRuns.replay),
            scopeId: excluded(routineRuns.scopeId),
            runStart: excluded(routineRuns.runStart),
            attemptFrom: excluded(routineRuns.attemptFrom),
            joinedAt: excluded(routineRuns.joinedAt),
            updatedAt: excluded(routineRuns.updatedAt),
          },
          setWhere: inWorkspace,
        })
        .returning({ id: routineRuns.id })
      return written.length > 0
    },

    deleteById: async (id: string) => {
      const removed = await db
        .delete(routineRuns)
        .where(and(eq(routineRuns.id, id), inWorkspace))
        .returning({ id: routineRuns.id })
      return removed.length > 0
    },
  }
}

export type RoutineRunsRepo = ReturnType<typeof createRoutineRunsRepo>

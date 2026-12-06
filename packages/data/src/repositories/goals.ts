import { and, desc, eq } from "drizzle-orm"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import { goals, type GoalRow, type NewGoalRow } from "../schema/goals"

export type GoalChanges = Partial<
  Pick<NewGoalRow, "title" | "status" | "targetMonth" | "icon" | "description">
> &
  Pick<NewGoalRow, "updatedAt">

export const createGoalsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(goals.workspaceId, workspaceId)
  const active = and(inWorkspace, isNotDeleted("goal", goals.id, workspaceId))

  return {
    list: () =>
      db.select().from(goals).where(active).orderBy(desc(goals.updatedAt), desc(goals.id)),

    byId: async (id: string): Promise<GoalRow | null> => {
      const [row] = await db
        .select()
        .from(goals)
        .where(and(eq(goals.id, id), active))
        .limit(1)
      return row ?? null
    },

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: goals.id })
        .from(goals)
        .where(and(eq(goals.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    insert: async (row: NewGoalRow): Promise<GoalRow> => {
      const [inserted] = await db.insert(goals).values(row).returning()
      return inserted!
    },

    update: async (id: string, changes: GoalChanges): Promise<GoalRow | null> => {
      const [row] = await db
        .update(goals)
        .set(changes)
        .where(and(eq(goals.id, id), active))
        .returning()
      return row ?? null
    },
  }
}

export type GoalsRepo = ReturnType<typeof createGoalsRepo>

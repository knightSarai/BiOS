import { and, asc, eq } from "drizzle-orm"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import type { AreaColor } from "../domain/areas"
import { areas, type AreaRow, type NewAreaRow } from "../schema/areas"

export type AreaChanges = {
  name?: string
  color?: AreaColor
}

export const createAreasRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(areas.workspaceId, workspaceId)
  const active = and(inWorkspace, isNotDeleted("area", areas.id, workspaceId))

  return {
    list: () =>
      db.select().from(areas).where(active).orderBy(asc(areas.createdAt), asc(areas.id)),

    byId: async (id: string): Promise<AreaRow | null> => {
      const [row] = await db
        .select()
        .from(areas)
        .where(and(eq(areas.id, id), active))
        .limit(1)
      return row ?? null
    },

    byIdIncludingDeleted: async (id: string): Promise<AreaRow | null> => {
      const [row] = await db
        .select()
        .from(areas)
        .where(and(eq(areas.id, id), inWorkspace))
        .limit(1)
      return row ?? null
    },

    byKey: async (key: string): Promise<AreaRow | null> => {
      const [row] = await db
        .select()
        .from(areas)
        .where(and(eq(areas.key, key), active))
        .orderBy(asc(areas.createdAt), asc(areas.id))
        .limit(1)
      return row ?? null
    },

    insert: async (row: NewAreaRow): Promise<AreaRow> => {
      const [inserted] = await db.insert(areas).values(row).returning()
      return inserted!
    },

    insertIfMissing: async (row: NewAreaRow) => {
      const inserted = await db.insert(areas).values(row).onConflictDoNothing().returning()
      return inserted.length > 0
    },

    update: async (id: string, changes: AreaChanges): Promise<AreaRow | null> => {
      const [row] = await db
        .update(areas)
        .set(changes)
        .where(and(eq(areas.id, id), active))
        .returning()
      return row ?? null
    },
  }
}

export type AreasRepo = ReturnType<typeof createAreasRepo>

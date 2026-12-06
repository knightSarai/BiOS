import { and, asc, eq, inArray } from "drizzle-orm"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import {
  activityFields,
  activityTypes,
  type ActivityFieldRow,
  type ActivityTypeRow,
  type NewActivityFieldRow,
  type NewActivityTypeRow,
} from "../schema/activity-types"

export type ActivityTypeChanges = Partial<
  Pick<NewActivityTypeRow, "parentId" | "name" | "color" | "icon" | "statusNames" | "timer">
> &
  Pick<NewActivityTypeRow, "updatedAt">

export type ActivityFieldChanges = Partial<Pick<NewActivityFieldRow, "name" | "options">> &
  Pick<NewActivityFieldRow, "updatedAt">

export const createActivityTypesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(activityTypes.workspaceId, workspaceId)
  const active = and(inWorkspace, isNotDeleted("activity_type", activityTypes.id, workspaceId))

  return {
    list: () =>
      db
        .select()
        .from(activityTypes)
        .where(active)
        .orderBy(asc(activityTypes.createdAt), asc(activityTypes.id)),

    byId: async (id: string): Promise<ActivityTypeRow | null> => {
      const [row] = await db
        .select()
        .from(activityTypes)
        .where(and(eq(activityTypes.id, id), active))
        .limit(1)
      return row ?? null
    },

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: activityTypes.id })
        .from(activityTypes)
        .where(and(eq(activityTypes.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    insert: async (row: NewActivityTypeRow): Promise<ActivityTypeRow> => {
      const [inserted] = await db.insert(activityTypes).values(row).returning()
      return inserted!
    },

    update: async (id: string, changes: ActivityTypeChanges): Promise<ActivityTypeRow | null> => {
      const [row] = await db
        .update(activityTypes)
        .set(changes)
        .where(and(eq(activityTypes.id, id), active))
        .returning()
      return row ?? null
    },
  }
}

export const createActivityFieldsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(activityFields.workspaceId, workspaceId)
  const active = and(inWorkspace, isNotDeleted("activity_field", activityFields.id, workspaceId))

  return {
    list: () =>
      db
        .select()
        .from(activityFields)
        .where(active)
        .orderBy(asc(activityFields.createdAt), asc(activityFields.id)),

    byId: async (id: string): Promise<ActivityFieldRow | null> => {
      const [row] = await db
        .select()
        .from(activityFields)
        .where(and(eq(activityFields.id, id), active))
        .limit(1)
      return row ?? null
    },

    byIds: async (ids: readonly string[]): Promise<ActivityFieldRow[]> => {
      if (ids.length === 0) return []
      return db
        .select()
        .from(activityFields)
        .where(and(inArray(activityFields.id, [...ids]), active))
        .orderBy(asc(activityFields.createdAt), asc(activityFields.id))
    },

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: activityFields.id })
        .from(activityFields)
        .where(and(eq(activityFields.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    insert: async (row: NewActivityFieldRow): Promise<ActivityFieldRow> => {
      const [inserted] = await db.insert(activityFields).values(row).returning()
      return inserted!
    },

    update: async (id: string, changes: ActivityFieldChanges): Promise<ActivityFieldRow | null> => {
      const [row] = await db
        .update(activityFields)
        .set(changes)
        .where(and(eq(activityFields.id, id), active))
        .returning()
      return row ?? null
    },
  }
}

export type ActivityTypesRepo = ReturnType<typeof createActivityTypesRepo>
export type ActivityFieldsRepo = ReturnType<typeof createActivityFieldsRepo>

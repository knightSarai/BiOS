import { and, asc, eq } from "drizzle-orm"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import {
  activityTypeFieldId,
  activityTypeFields,
  type ActivityTypeFieldRow,
  type NewActivityTypeFieldRow,
} from "../schema/activity-types"

export type NewActivityTypeField = Omit<NewActivityTypeFieldRow, "id" | "workspaceId">

export const createActivityTypeFieldsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(activityTypeFields.workspaceId, workspaceId)
  const ofType = (typeId: string) => and(inWorkspace, eq(activityTypeFields.typeId, typeId))
  const ofField = (fieldId: string) => and(inWorkspace, eq(activityTypeFields.fieldId, fieldId))

  return {
    list: () =>
      db
        .select()
        .from(activityTypeFields)
        .where(
          and(
            inWorkspace,
            isNotDeleted("activity_type", activityTypeFields.typeId, workspaceId),
            isNotDeleted("activity_field", activityTypeFields.fieldId, workspaceId)
          )
        )
        .orderBy(asc(activityTypeFields.typeId), asc(activityTypeFields.sortKey)),

    forType: (typeId: string) =>
      db
        .select()
        .from(activityTypeFields)
        .where(ofType(typeId))
        .orderBy(asc(activityTypeFields.sortKey)),

    forField: (fieldId: string) =>
      db
        .select()
        .from(activityTypeFields)
        .where(ofField(fieldId))
        .orderBy(asc(activityTypeFields.typeId)),

    insertIfMissing: async (row: NewActivityTypeField): Promise<ActivityTypeFieldRow | null> => {
      const [inserted] = await db
        .insert(activityTypeFields)
        .values({ ...row, id: activityTypeFieldId(row.typeId, row.fieldId), workspaceId })
        .onConflictDoNothing()
        .returning()
      return inserted ?? null
    },

    deleteLink: async (typeId: string, fieldId: string) => {
      const removed = await db
        .delete(activityTypeFields)
        .where(and(ofType(typeId), eq(activityTypeFields.fieldId, fieldId)))
        .returning({ id: activityTypeFields.id })
      return removed.length > 0
    },

    deleteForType: async (typeId: string) => {
      const removed = await db
        .delete(activityTypeFields)
        .where(ofType(typeId))
        .returning({ id: activityTypeFields.id })
      return removed.length
    },

    deleteForField: async (fieldId: string) => {
      const removed = await db
        .delete(activityTypeFields)
        .where(ofField(fieldId))
        .returning({ id: activityTypeFields.id })
      return removed.length
    },
  }
}

export type ActivityTypeFieldsRepo = ReturnType<typeof createActivityTypeFieldsRepo>

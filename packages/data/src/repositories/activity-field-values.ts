import { and, asc, count, eq, inArray, sql } from "drizzle-orm"
import { isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import {
  activityFieldValueId,
  activityFieldValues,
  type NewActivityFieldValueRow,
} from "../schema/activity-types"
import { isLiveActivity } from "./activities"

export type NewActivityFieldValue = Omit<NewActivityFieldValueRow, "id" | "workspaceId">

export const createActivityFieldValuesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(activityFieldValues.workspaceId, workspaceId)
  // The marker check also covers values whose activity row is already gone.
  const ofLiveActivity = and(
    isNotDeleted("activity", activityFieldValues.activityId, workspaceId),
    isLiveActivity(workspaceId, activityFieldValues.activityId)
  )
  const ofLiveField = isNotDeleted("activity_field", activityFieldValues.fieldId, workspaceId)
  const live = and(inWorkspace, ofLiveActivity, ofLiveField)

  const toRow = (value: NewActivityFieldValue): NewActivityFieldValueRow => ({
    ...value,
    id: activityFieldValueId(value.activityId, value.fieldId),
    workspaceId,
  })

  const upsertRows = (rows: NewActivityFieldValueRow[]) =>
    db
      .insert(activityFieldValues)
      .values(rows)
      .onConflictDoUpdate({
        target: activityFieldValues.id,
        set: {
          value: sql`excluded.${sql.identifier(activityFieldValues.value.name)}`,
          updatedAt: sql`excluded.${sql.identifier(activityFieldValues.updatedAt.name)}`,
        },
        setWhere: inWorkspace,
      })
      .returning({ id: activityFieldValues.id })

  return {
    listForActivity: (activityId: string) =>
      db
        .select()
        .from(activityFieldValues)
        .where(and(inWorkspace, ofLiveField, eq(activityFieldValues.activityId, activityId)))
        .orderBy(asc(activityFieldValues.fieldId)),

    listForActivities: async (activityIds: readonly string[]) => {
      if (activityIds.length === 0) return []
      return db
        .select()
        .from(activityFieldValues)
        .where(
          and(inWorkspace, ofLiveField, inArray(activityFieldValues.activityId, [...activityIds]))
        )
        .orderBy(asc(activityFieldValues.activityId), asc(activityFieldValues.fieldId))
    },

    listForField: (fieldId: string) =>
      db
        .select()
        .from(activityFieldValues)
        .where(and(inWorkspace, ofLiveActivity, eq(activityFieldValues.fieldId, fieldId)))
        .orderBy(asc(activityFieldValues.activityId)),

    // Every row deleteForField removes, values of binned activities included.
    activityIdsForFieldIncludingDeleted: async (fieldId: string) =>
      (
        await db
          .select({ activityId: activityFieldValues.activityId })
          .from(activityFieldValues)
          .where(and(inWorkspace, eq(activityFieldValues.fieldId, fieldId)))
          .orderBy(asc(activityFieldValues.activityId))
      ).map((row) => row.activityId),

    countByField: () =>
      db
        .select({ fieldId: activityFieldValues.fieldId, valueCount: count() })
        .from(activityFieldValues)
        .where(live)
        .groupBy(activityFieldValues.fieldId)
        .orderBy(asc(activityFieldValues.fieldId)),

    upsert: async (value: NewActivityFieldValue) =>
      (await upsertRows([toRow(value)])).length > 0,

    upsertMany: async (values: readonly NewActivityFieldValue[]) => {
      if (values.length === 0) return 0
      return (await upsertRows(values.map(toRow))).length
    },

    deleteOne: async (activityId: string, fieldId: string) => {
      const removed = await db
        .delete(activityFieldValues)
        .where(and(inWorkspace, eq(activityFieldValues.id, activityFieldValueId(activityId, fieldId))))
        .returning({ id: activityFieldValues.id })
      return removed.length > 0
    },

    deleteForField: async (fieldId: string) => {
      const removed = await db
        .delete(activityFieldValues)
        .where(and(inWorkspace, eq(activityFieldValues.fieldId, fieldId)))
        .returning({ id: activityFieldValues.id })
      return removed.length
    },

    deleteForActivity: async (activityId: string) => {
      const removed = await db
        .delete(activityFieldValues)
        .where(and(inWorkspace, eq(activityFieldValues.activityId, activityId)))
        .returning({ id: activityFieldValues.id })
      return removed.length
    },
  }
}

export type ActivityFieldValuesRepo = ReturnType<typeof createActivityFieldValuesRepo>

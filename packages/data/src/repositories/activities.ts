import { and, asc, count, desc, eq, getColumns, inArray, isNull, max, sql, type SQL } from "drizzle-orm"
import type { SQLiteColumn } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
import { hasNoDeletedAncestor, isNotDeleted } from "../db/deletions-query"
import type { DataDb } from "../db/types"
import { ACTIVITY_STATUSES, isOpenStatus } from "../domain/status"
import { activities, type ActivityRecord, type NewActivityRecord } from "../schema/activities"

export type NewActivityRow = Omit<NewActivityRecord, "workspaceId">

export type ActivityChanges = Partial<
  Pick<
    NewActivityRecord,
    | "areaId"
    | "goalId"
    | "parentId"
    | "typeId"
    | "dueDate"
    | "number"
    | "title"
    | "status"
    | "reopenStatus"
    | "timer"
    | "series"
    | "completedAt"
    | "derivedFrom"
  >
> &
  Pick<NewActivityRecord, "updatedAt">

export type DerivedChanges = {
  title?: string
  derivedFrom: string | null
  updatedAt?: UtcDatetime
}

const OPEN_STATUSES = ACTIVITY_STATUSES.filter(isOpenStatus)

// Live means neither the activity nor any activity above it carries a deletion marker.
export const isLiveActivity = (workspaceId: string, start?: SQLiteColumn | SQL) =>
  hasNoDeletedAncestor({
    kind: "activity",
    table: activities,
    id: activities.id,
    parentId: activities.parentId,
    workspaceIdColumn: activities.workspaceId,
    workspaceId,
    start,
  })

export const createActivitiesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(activities.workspaceId, workspaceId)
  const active = and(inWorkspace, isLiveActivity(workspaceId))

  // A deleted goal reads back as no goal; the stored link stays so Undo brings it back.
  const columns = {
    ...getColumns(activities),
    goalId: sql<string | null>`case when ${isNotDeleted("goal", activities.goalId, workspaceId)} then ${activities.goalId} else null end`,
  }

  const selectActive = (where?: SQL) =>
    db.select(columns).from(activities).where(and(active, where))

  return {
    list: (filter: { areaId?: string } = {}): Promise<ActivityRecord[]> =>
      selectActive(filter.areaId === undefined ? undefined : eq(activities.areaId, filter.areaId))
        .orderBy(desc(activities.updatedAt), desc(activities.id)),

    byId: async (id: string): Promise<ActivityRecord | null> => {
      const [row] = await selectActive(eq(activities.id, id)).limit(1)
      return row ?? null
    },

    byIds: async (ids: readonly string[]): Promise<ActivityRecord[]> => {
      if (ids.length === 0) return []
      return selectActive(inArray(activities.id, [...ids])).orderBy(asc(activities.id))
    },

    byIdIncludingDeleted: async (id: string): Promise<ActivityRecord | null> => {
      const [row] = await db
        .select(columns)
        .from(activities)
        .where(and(eq(activities.id, id), inWorkspace))
        .limit(1)
      return row ?? null
    },

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: activities.id })
        .from(activities)
        .where(and(eq(activities.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    children: (parentId: string): Promise<ActivityRecord[]> =>
      selectActive(eq(activities.parentId, parentId)).orderBy(
        asc(activities.createdAt),
        asc(activities.number),
        asc(activities.id)
      ),

    listByAreaOrderedByNumber: (areaId: string): Promise<ActivityRecord[]> =>
      selectActive(eq(activities.areaId, areaId)).orderBy(asc(activities.number), asc(activities.id)),

    // Counts deleted rows too, so Undo never brings back a number someone reused.
    maxNumberInArea: async (areaId: string) => {
      const [row] = await db
        .select({ highest: max(activities.number) })
        .from(activities)
        .where(and(inWorkspace, eq(activities.areaId, areaId)))
      return row?.highest ?? 0
    },

    openCountsByArea: () =>
      db
        .select({ areaId: activities.areaId, openCount: count() })
        .from(activities)
        .where(
          and(
            active,
            inArray(activities.status, OPEN_STATUSES),
            isNull(activities.generated)
          )
        )
        .groupBy(activities.areaId)
        .orderBy(asc(activities.areaId)),

    countByType: async (typeId: string) => {
      const [row] = await db
        .select({ total: count() })
        .from(activities)
        .where(and(active, eq(activities.typeId, typeId)))
      return row?.total ?? 0
    },

    idsByType: async (typeId: string) =>
      (
        await db
          .select({ id: activities.id })
          .from(activities)
          .where(and(active, eq(activities.typeId, typeId)))
          .orderBy(asc(activities.id))
      ).map((row) => row.id),

    // Every row clearType changes, binned activities included.
    idsByTypeIncludingDeleted: async (typeId: string) =>
      (
        await db
          .select({ id: activities.id })
          .from(activities)
          .where(and(inWorkspace, eq(activities.typeId, typeId)))
          .orderBy(asc(activities.id))
      ).map((row) => row.id),

    insert: async (row: NewActivityRow) => {
      await db.insert(activities).values({ ...row, workspaceId })
    },

    insertMany: async (rows: readonly NewActivityRow[]) => {
      if (rows.length === 0) return
      await db.insert(activities).values(rows.map((row) => ({ ...row, workspaceId })))
    },

    update: async (id: string, changes: ActivityChanges) => {
      const changed = await db
        .update(activities)
        .set(changes)
        .where(and(eq(activities.id, id), active))
        .returning({ id: activities.id })
      return changed.length > 0
    },

    // Leaves updatedAt alone, so a batch created together keeps its creation order.
    completeDoneAt: async (ids: readonly string[], completedAt: UtcDatetime) => {
      if (ids.length === 0) return 0
      const changed = await db
        .update(activities)
        .set({ completedAt })
        .where(and(inArray(activities.id, [...ids]), eq(activities.status, "done"), active))
        .returning({ id: activities.id })
      return changed.length
    },

    // Hidden rows too, so undoing an activity's delete never brings back a dead type.
    clearType: async (typeId: string, updatedAt: UtcDatetime) => {
      const changed = await db
        .update(activities)
        .set({ typeId: null, updatedAt })
        .where(and(eq(activities.typeId, typeId), inWorkspace))
        .returning({ id: activities.id })
      return changed.length
    },

    // Undo of a delete whose parent is gone too brings it back at the top level.
    detachIncludingDeleted: async (id: string, updatedAt: UtcDatetime) => {
      const changed = await db
        .update(activities)
        .set({ parentId: null, updatedAt })
        .where(and(eq(activities.id, id), inWorkspace))
        .returning({ id: activities.id })
      return changed.length > 0
    },

    // Repairing a stale title on read leaves updatedAt alone; only a local edit moves it.
    updateDerived: async (id: string, changes: DerivedChanges) => {
      const changed = await db
        .update(activities)
        .set({
          derivedFrom: changes.derivedFrom,
          ...(changes.title === undefined ? {} : { title: changes.title }),
          ...(changes.updatedAt === undefined ? {} : { updatedAt: changes.updatedAt }),
        })
        .where(and(eq(activities.id, id), active))
        .returning({ id: activities.id })
      return changed.length > 0
    },

    // Moves the marker only while it still names the content it was derived from; updatedAt stays.
    advanceDerivedFrom: async (id: string, fromHead: string, toHead: string) => {
      const changed = await db
        .update(activities)
        .set({ derivedFrom: toHead })
        .where(and(eq(activities.id, id), eq(activities.derivedFrom, fromHead), active))
        .returning({ id: activities.id })
      return changed.length > 0
    },
  }
}

export type ActivitiesRepo = ReturnType<typeof createActivitiesRepo>

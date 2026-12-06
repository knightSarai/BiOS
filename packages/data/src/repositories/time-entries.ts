import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL } from "drizzle-orm"
import type { UtcDatetime } from "@knight-os/core/datetime"
import type { DataDb } from "../db/types"
import {
  timeEntries,
  type NewTimeEntryRecord,
  type TimeEntryRecord,
  type TimeEntryRow,
} from "../schema/time-entries"
import { isLiveActivity } from "./activities"

export type NewTimeEntryRow = Omit<NewTimeEntryRecord, "workspaceId">

export type TimeEntryChanges = Partial<
  Pick<NewTimeEntryRecord, "activityId" | "endedAt" | "reconciledEnd" | "recording" | "by">
>

export const toTimeEntryRow = (record: TimeEntryRecord): TimeEntryRow => {
  const base = {
    id: record.id,
    workspaceId: record.workspaceId,
    activityId: record.activityId,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    reconciledEnd: record.reconciledEnd,
    startedBy: record.startedBy,
    by: record.by,
  }
  if (record.source === "timer") {
    if (record.recording === null) {
      throw new Error(`Timer entry ${record.id} has no recording state.`)
    }
    return { ...base, source: "timer", recording: record.recording, loggedAt: null }
  }
  if (record.endedAt === null || record.loggedAt === null) {
    throw new Error(`Manual entry ${record.id} needs an end and a logged time.`)
  }
  return {
    ...base,
    source: "manual",
    endedAt: record.endedAt,
    loggedAt: record.loggedAt,
    recording: null,
  }
}

export const createTimeEntriesRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(timeEntries.workspaceId, workspaceId)
  const active = and(inWorkspace, isLiveActivity(workspaceId, timeEntries.activityId))
  const open = and(isNull(timeEntries.endedAt), isNull(timeEntries.reconciledEnd))
  const chronological = [asc(timeEntries.startedAt), asc(timeEntries.id)] as const

  const listActive = async (where?: SQL) =>
    (
      await db
        .select()
        .from(timeEntries)
        .where(and(active, where))
        .orderBy(...chronological)
    ).map(toTimeEntryRow)

  return {
    listForActivity: (activityId: string) => listActive(eq(timeEntries.activityId, activityId)),

    listForActivities: async (activityIds: readonly string[]) => {
      if (activityIds.length === 0) return []
      return listActive(inArray(timeEntries.activityId, [...activityIds]))
    },

    listAll: () => listActive(),

    running: async (): Promise<TimeEntryRow | null> => {
      const [record] = await db
        .select()
        .from(timeEntries)
        .where(and(active, open))
        .orderBy(desc(timeEntries.startedAt), desc(timeEntries.id))
        .limit(1)
      return record === undefined ? null : toTimeEntryRow(record)
    },

    listOpen: () => listActive(open),

    // Open timers on activities that are gone too, so a timer left behind can be closed.
    listOpenIncludingDeleted: async () =>
      (
        await db
          .select()
          .from(timeEntries)
          .where(and(inWorkspace, open))
          .orderBy(...chronological)
      ).map(toTimeEntryRow),

    insert: async (row: NewTimeEntryRow) => {
      await db.insert(timeEntries).values({ ...row, workspaceId })
    },

    insertMany: async (rows: readonly NewTimeEntryRow[]) => {
      if (rows.length === 0) return
      await db.insert(timeEntries).values(rows.map((row) => ({ ...row, workspaceId })))
    },

    existsIncludingDeleted: async (id: string) => {
      const [row] = await db
        .select({ id: timeEntries.id })
        .from(timeEntries)
        .where(and(eq(timeEntries.id, id), inWorkspace))
        .limit(1)
      return row !== undefined
    },

    update: async (id: string, changes: TimeEntryChanges) => {
      const changed = await db
        .update(timeEntries)
        .set(changes)
        .where(and(eq(timeEntries.id, id), inWorkspace))
        .returning({ id: timeEntries.id })
      return changed.length > 0
    },

    closeOpenForActivities: async (activityIds: readonly string[], endedAt: UtcDatetime) => {
      if (activityIds.length === 0) return 0
      const changed = await db
        .update(timeEntries)
        .set({ endedAt })
        .where(
          and(
            inWorkspace,
            inArray(timeEntries.activityId, [...activityIds]),
            open
          )
        )
        .returning({ id: timeEntries.id })
      return changed.length
    },

    closeAllOpen: async (endedAt: UtcDatetime) => {
      const changed = await db
        .update(timeEntries)
        .set({ endedAt })
        .where(and(active, open))
        .returning({ id: timeEntries.id })
      return changed.length
    },

    discardPendingEndedForActivities: async (activityIds: readonly string[]) => {
      if (activityIds.length === 0) return 0
      const changed = await db
        .update(timeEntries)
        .set({ recording: "discarded" })
        .where(
          and(
            inWorkspace,
            inArray(timeEntries.activityId, [...activityIds]),
            eq(timeEntries.source, "timer"),
            eq(timeEntries.recording, "pending"),
            isNotNull(timeEntries.endedAt)
          )
        )
        .returning({ id: timeEntries.id })
      return changed.length
    },

    deleteByIds: async (ids: readonly string[]) => {
      if (ids.length === 0) return 0
      const removed = await db
        .delete(timeEntries)
        .where(and(inWorkspace, inArray(timeEntries.id, [...ids])))
        .returning({ id: timeEntries.id })
      return removed.length
    },
  }
}

export type TimeEntriesRepo = ReturnType<typeof createTimeEntriesRepo>

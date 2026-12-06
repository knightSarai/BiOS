import { now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { BadRequestError, NotFoundError } from "@knight-os/core/errors"
import { buildCopiedContentUpdate } from "../content"
import { activityKey } from "../domain/areas"
import {
  byFieldName,
  formatFieldValue,
  keepValidValues,
  setFieldValue,
  type FieldValue,
  type FieldValues,
} from "../domain/fields"
import { type ActivityStatus } from "../domain/status"
import { byCreation } from "../domain/sub-activities"
import { parseTimerConfig, type TimerConfig, type TimerSound } from "../domain/timer"
import { resolveTypeFields } from "../domain/type-tree"
import type { ActivityChanges, Repos } from "../repositories"
import type { ActivityRecord, ActivityRow } from "../schema/activities"
import type { ActivityFieldRow } from "../schema/activity-types"
import type { MentionTargetKey } from "../schema/notebook"
import { deletionKey, uuidV7 } from "../schema/helpers"
import {
  descendantsOf,
  insertActivities,
  missingParent,
  ownerOf,
  requireDueDate,
  requireGoal,
  seedContent,
  typeFieldsOf,
  valueFieldsOf,
  type NewActivity,
  type WriteContent,
} from "./activity-rows"
import {
  appendOwnerContent,
  contentHeadOf,
  copyFileRefs,
  copyMentions,
  renameOwnerContent,
} from "./content"
import type { UseCaseContext } from "./context"
import { syncEntityFolderInTx } from "./entity-folders"
import {
  adoptInTx,
  catchUpInTx,
  moveInTx,
  rejoinInTx,
  retimeInTx,
  setStatusInTx,
  splitOffInTx,
} from "./routines"
import { latestEnd, logSessions, type LoggedSession, type LoggedSpan } from "./time-entries"

export { InvalidParentError, type CreatedActivity, type NewActivity } from "./activity-rows"

export type SeriesHolder = Omit<NewActivity, "parentId" | "generated" | "series">

type CopyPlan = { source: ActivityRow; copyId: string; parentCopyId: string | null }

const fieldValuesByActivity = async (repos: Repos, ids: readonly string[]) => {
  const byActivity = new Map<string, FieldValues>()
  for (const row of await repos.activityFieldValues.listForActivities(ids)) {
    byActivity.set(row.activityId, { ...byActivity.get(row.activityId), [row.fieldId]: row.value })
  }
  return byActivity
}

export const hydrateActivities = async (
  repos: Repos,
  rows: readonly ActivityRecord[]
): Promise<ActivityRow[]> => {
  const values = await fieldValuesByActivity(
    repos,
    rows.map((row) => row.id)
  )
  return rows.map((row) => ({ ...row, fields: values.get(row.id) ?? {} }))
}

export const hydrateActivity = async (repos: Repos, row: ActivityRecord | null) =>
  row === null ? null : ((await hydrateActivities(repos, [row]))[0] ?? null)

const loadActivity = async (repos: Repos, id: string) =>
  hydrateActivity(repos, await repos.activities.byId(id))


// Reads the definitions once, so summarizing many activities doesn't reread them per row.
const fieldsShownOn = async (repos: Repos) => {
  const [types, links, library] = await Promise.all([
    repos.activityTypes.list(),
    repos.activityTypeFields.list(),
    repos.activityFields.list(),
  ])
  const byName = library.sort(byFieldName)
  return (row: ActivityRow) => {
    const typeFields =
      row.typeId === null ? [] : resolveTypeFields(types, links, byName, row.typeId)
    const onType = new Set(typeFields.map((field) => field.id))
    const held = byName.filter((field) => !onType.has(field.id) && field.id in row.fields)
    return [...typeFields, ...held]
  }
}

// "Reps 8 · Weight 60", in the type's field order, then any values it holds for other fields.
const fieldDetails = (row: ActivityRow, fields: ActivityFieldRow[]) =>
  fields
    .flatMap((field) => {
      const value = row.fields[field.id]
      return value === undefined ? [] : [`${field.name} ${formatFieldValue(field, value)}`]
    })
    .join(" · ")

const areaKeysOf = async (repos: Repos) =>
  new Map((await repos.areas.list()).map((area) => [area.id, area.key]))

const keyOf = (areaKeys: ReadonlyMap<string, string>, row: ActivityRecord) =>
  activityKey(areaKeys.get(row.areaId) ?? "?", row.number)

const summarizer = async (repos: Repos) => {
  const [areaKeys, fieldsOf] = await Promise.all([areaKeysOf(repos), fieldsShownOn(repos)])
  return (row: ActivityRow) => ({
    id: row.id,
    key: keyOf(areaKeys, row),
    title: row.title,
    status: row.status,
    parentId: row.parentId,
    typeId: row.typeId,
    details: fieldDetails(row, fieldsOf(row)),
  })
}


const COUNTDOWN_PARENT = "An activity with sub-activities can't use a countdown timer."

// A parent's time is the sum of its sub-activities', so it never counts down itself.
const requireNoCountdownParents = (activities: readonly NewActivity[]) => {
  const parentIds = new Set(activities.flatMap((activity) => activity.parentId ?? []))
  const countdownParent = activities.some(
    (activity) =>
      activity.id !== undefined && parentIds.has(activity.id) && activity.timer?.mode === "down"
  )
  if (countdownParent) throw new BadRequestError(COUNTDOWN_PARENT)
}

const countingUp = (timer: TimerConfig | null | undefined): TimerConfig | null | undefined =>
  timer?.mode === "down" ? { mode: "up", sound: timer.sound } : timer

// Parents outside the batch, which may gain their first sub-activities from it.
const outsideParents = (activities: readonly NewActivity[]) => {
  const ids = new Set(activities.flatMap((activity) => activity.id ?? []))
  return activities.flatMap((activity) =>
    activity.parentId && !ids.has(activity.parentId) ? [activity.parentId] : []
  )
}

const touch = async (repos: Repos, id: string, changes: Omit<ActivityChanges, "updatedAt">) => {
  await repos.activities.update(id, { ...changes, updatedAt: parseUtc(now()) })
  return loadActivity(repos, id)
}


export const listActivities = async (ctx: UseCaseContext, input: { areaId?: string } = {}) =>
  hydrateActivities(ctx.repos, await ctx.repos.activities.list({ areaId: input.areaId }))

export const getActivity = (ctx: UseCaseContext, input: { id: string }) =>
  loadActivity(ctx.repos, input.id)

export const getActivityDetail = async (ctx: UseCaseContext, input: { id: string }) => {
  const activity = await loadActivity(ctx.repos, input.id)
  if (!activity) return null
  return { activity, area: await ctx.repos.areas.byId(activity.areaId) }
}

export const getActivitySummary = async (ctx: UseCaseContext, input: { id: string }) => {
  const activity = await loadActivity(ctx.repos, input.id)
  if (!activity) return null
  return (await summarizer(ctx.repos))(activity)
}

// Every level under the activity, each with its parentId so the tree can be rebuilt.
export const listSubActivities = async (ctx: UseCaseContext, input: { parentId: string }) => {
  const rows = await hydrateActivities(ctx.repos, await descendantsOf(ctx.repos, input.parentId))
  const summarize = await summarizer(ctx.repos)
  return rows.sort(byCreation).map(summarize)
}

// Everything except the activity itself and its own sub-activities, which would make a loop.
export const listParentCandidates = async (ctx: UseCaseContext, input: { id: string }) => {
  const excluded = new Set([
    input.id,
    ...(await descendantsOf(ctx.repos, input.id)).map((row) => row.id),
  ])
  const [rows, areaKeys] = await Promise.all([ctx.repos.activities.list(), areaKeysOf(ctx.repos)])
  return rows
    .filter((row) => !excluded.has(row.id))
    .map((row) => ({ id: row.id, key: keyOf(areaKeys, row), title: row.title, status: row.status }))
}

export const getOpenCountsByArea = async (ctx: UseCaseContext): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await ctx.repos.activities.openCountsByArea()).map((row) => [row.areaId, row.openCount])
  )

// Done with time typed in was finished when that time ended, not when it was saved.
const completeAtLatestEnd = async (
  repos: Repos,
  ids: readonly string[],
  logged: readonly { endedAt: UtcDatetime }[]
) => {
  const ended = latestEnd(logged)
  if (ended !== null) await repos.activities.completeDoneAt(ids, ended)
}

// Time typed in with the activities saves with them or not at all.
export const createActivities = (
  ctx: UseCaseContext,
  input: { activities: NewActivity[]; logged?: readonly LoggedSession[] }
) => {
  requireNoCountdownParents(input.activities)
  return ctx.withTransaction(async (repos) => {
    const created = await adoptInTx(
      repos,
      ctx.workspaceId,
      outsideParents(input.activities),
      () => insertActivities(repos, input.activities)
    )
    const logged = input.logged ?? []
    if (logged.length > 0) {
      await logSessions(repos, ctx.workspaceId, logged)
      await completeAtLatestEnd(
        repos,
        created.map((activity) => activity.id),
        logged
      )
    }
    return created
  })
}

// Repeats under an empty parent make it a series. A parent that already has sub-activities
// keeps them, and the repeats go under a new `holder` among them, which alone carries the notes.
// Time typed in goes on whichever holds the repeats, which counts up through them: a countdown
// the parent or holder had becomes a stopwatch with the same sound.
export const addSeries = (
  ctx: UseCaseContext,
  input: {
    parentId: string
    holder: SeriesHolder
    repeats: NewActivity[]
    logged?: readonly LoggedSpan[]
  }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.parentId))) throw missingParent()
    const nested = (await repos.activities.children(input.parentId)).length > 0
    const holderId = input.holder.id ?? uuidV7()
    const seriesId = nested ? holderId : input.parentId
    const created = await adoptInTx(repos, ctx.workspaceId, [input.parentId], () =>
      insertActivities(repos, [
        ...(nested
          ? [
              {
                ...input.holder,
                id: holderId,
                parentId: input.parentId,
                series: true,
                timer: countingUp(input.holder.timer),
              },
            ]
          : []),
        ...input.repeats.map((repeat) => ({
          ...repeat,
          parentId: seriesId,
          ...(nested ? { notes: "", content: undefined } : {}),
        })),
      ])
    )
    if (!nested) {
      await repos.activities.update(input.parentId, { series: true, updatedAt: parseUtc(now()) })
    }
    const logged = input.logged ?? []
    if (logged.length > 0) {
      await logSessions(
        repos,
        ctx.workspaceId,
        logged.map((span) => ({ ...span, activityId: seriesId }))
      )
      await completeAtLatestEnd(
        repos,
        created.map((activity) => activity.id),
        logged
      )
    }
    return created
  })

// Time added by hand after an activity is done; it never changes a status. It replaces timer
// time still waiting on done activities at or under it (a step that ticked itself), so the
// same stretch is never counted twice. An activity still open keeps its clock.
export const logActivityTime = (
  ctx: UseCaseContext,
  input: { sessions: readonly LoggedSession[] }
) =>
  ctx.withTransaction(async (repos) => {
    const rows = await logSessions(repos, ctx.workspaceId, input.sessions)
    const roots = [...new Set(input.sessions.map((session) => session.activityId))]
    const subtree = new Map<string, ActivityRecord>()
    for (const row of await repos.activities.byIds(roots)) subtree.set(row.id, row)
    for (const root of roots) {
      for (const row of await descendantsOf(repos, root)) subtree.set(row.id, row)
    }
    const doneIds = [...subtree.values()].flatMap((row) => (row.status === "done" ? [row.id] : []))
    await repos.timeEntries.discardPendingEndedForActivities(doneIds)
    return rows
  })

// `recordTime` is Done from the timer: what it timed is kept on the activity (and each lap)
// instead of being dropped and offered back as time to add.
export const setActivityStatus = (
  ctx: UseCaseContext,
  input: { id: string; status: ActivityStatus; recordTime?: boolean }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    const discarded = await setStatusInTx(
      repos,
      ctx.workspaceId,
      input.id,
      input.status,
      null,
      input.recordTime ?? false
    )
    const activity = await loadActivity(repos, input.id)
    return activity ? { activity, discarded } : null
  })

export const toggleActivityDone = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    const row = await repos.activities.byId(input.id)
    if (!row) return null
    const status = row.status === "done" ? row.reopenStatus : "done"
    await setStatusInTx(repos, ctx.workspaceId, input.id, status)
    return loadActivity(repos, input.id)
  })

export const setActivityParent = (
  ctx: UseCaseContext,
  input: { id: string; parentId: string | null }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await moveInTx(repos, ctx.workspaceId, input.id, input.parentId))) return null
    return loadActivity(repos, input.id)
  })

export const moveActivityToArea = (ctx: UseCaseContext, input: { id: string; areaId: string }) =>
  ctx.withTransaction(async (repos) => {
    const row = await repos.activities.byId(input.id)
    if (!row) return null
    if (!(await repos.areas.byId(input.areaId))) {
      throw new NotFoundError("The area to move into doesn't exist.")
    }
    if (row.areaId === input.areaId) return hydrateActivity(repos, row)
    const moved = await touch(repos, input.id, {
      areaId: input.areaId,
      number: (await repos.activities.maxNumberInArea(input.areaId)) + 1,
    })
    await syncEntityFolderInTx(repos, { kind: "activity", id: input.id })
    return moved
  })

// Numbered in their old order, so HOME-3 comes before HOME-14 in the new area too. Each
// activity's folder follows it to the new area.
export const moveAllToAreaInTx = async (repos: Repos, fromAreaId: string, toAreaId: string) => {
  const rows = await repos.activities.listByAreaOrderedByNumber(fromAreaId)
  const first = (await repos.activities.maxNumberInArea(toAreaId)) + 1
  const updatedAt = parseUtc(now())
  for (const [index, row] of rows.entries()) {
    await repos.activities.update(row.id, { areaId: toAreaId, number: first + index, updatedAt })
  }
  for (const row of rows) await syncEntityFolderInTx(repos, { kind: "activity", id: row.id })
  return rows.map((row) => row.id)
}

export const moveAllActivitiesToArea = (
  ctx: UseCaseContext,
  input: { fromAreaId: string; toAreaId: string }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.areas.byId(input.toAreaId))) {
      throw new NotFoundError("The area to move into doesn't exist.")
    }
    if (input.fromAreaId === input.toAreaId) return []
    return moveAllToAreaInTx(repos, input.fromAreaId, input.toAreaId)
  })

export const setActivityGoal = (
  ctx: UseCaseContext,
  input: { id: string; goalId: string | null }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    return touch(repos, input.id, { goalId: await requireGoal(repos, input.goalId) })
  })

export const setActivityDueDate = (
  ctx: UseCaseContext,
  input: { id: string; dueDate: string | null }
) => {
  const dueDate = requireDueDate(input.dueDate)
  return ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    return touch(repos, input.id, { dueDate })
  })
}

export const setActivityFieldValue = (
  ctx: UseCaseContext,
  input: { id: string; fieldId: string; value: FieldValue | null }
) =>
  ctx.withTransaction(async (repos) => {
    const row = await loadActivity(repos, input.id)
    if (!row) return null
    const fields = await valueFieldsOf(repos, row.typeId, Object.keys(row.fields))
    const field = fields.find((candidate) => candidate.id === input.fieldId)
    if (!field) {
      throw new BadRequestError("This field isn't on the activity's type and holds no value.")
    }
    const value = setFieldValue(row.fields, field, input.value)[field.id]
    const updatedAt = parseUtc(now())
    if (value === undefined) {
      await repos.activityFieldValues.deleteOne(row.id, field.id)
    } else {
      await repos.activityFieldValues.upsert({
        activityId: row.id,
        fieldId: field.id,
        value,
        updatedAt,
      })
    }
    await repos.activities.update(row.id, { updatedAt })
    return loadActivity(repos, row.id)
  })

// Values stay with the activity, including those for fields the new type doesn't have.
export const changeActivityType = (
  ctx: UseCaseContext,
  input: { id: string; typeId: string | null }
) =>
  ctx.withTransaction(async (repos) => {
    const row = await repos.activities.byId(input.id)
    if (!row) return null
    if (row.typeId === input.typeId) return hydrateActivity(repos, row)
    await typeFieldsOf(repos, input.typeId)
    await retimeInTx(repos, ctx.workspaceId, () =>
      repos.activities.update(input.id, { typeId: input.typeId, updatedAt: parseUtc(now()) })
    )
    return loadActivity(repos, input.id)
  })

export const setActivityTimer = (
  ctx: UseCaseContext,
  input: { id: string; timer: TimerConfig | null }
) => {
  const timer = input.timer === null ? null : parseTimerConfig(input.timer)
  return ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    if (timer?.mode === "down" && (await repos.activities.children(input.id)).length > 0) {
      throw new BadRequestError(COUNTDOWN_PARENT)
    }
    await retimeInTx(repos, ctx.workspaceId, () =>
      repos.activities.update(input.id, { timer, updatedAt: parseUtc(now()) })
    )
    return loadActivity(repos, input.id)
  })
}

// Changes only the sound, so a countdown keeps its time. An activity with no timer of its
// own takes its type's, so it's left alone rather than frozen with a copy of that timer;
// a parent always counts up, so it can take a count-up of its own.
export const setActivitySound = (
  ctx: UseCaseContext,
  input: { id: string; sound: TimerSound }
) =>
  ctx.withTransaction(async (repos) => {
    const row = await repos.activities.byId(input.id)
    if (!row) return null
    const isParent = (await repos.activities.children(input.id)).length > 0
    const timer: TimerConfig | null = row.timer
      ? { ...row.timer, sound: input.sound }
      : isParent
        ? { mode: "up", sound: input.sound }
        : null
    if (!timer) return hydrateActivity(repos, row)
    return touch(repos, input.id, { timer: parseTimerConfig(timer) })
  })

export const renameActivity = (ctx: UseCaseContext, input: { id: string; title: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    await renameOwnerContent(repos, ownerOf(input.id), input.title)
    const renamed = await touch(repos, input.id, {
      title: input.title,
      derivedFrom: await contentHeadOf(repos, ownerOf(input.id)),
    })
    await syncEntityFolderInTx(repos, { kind: "activity", id: input.id })
    return renamed
  })

// Parents are planned before their children, so each copy's parent exists when it's inserted.
const planCopies = async (
  repos: Repos,
  source: ActivityRecord,
  parentCopyId: string | null,
  copyIds: Readonly<Record<string, string>>,
  plans: CopyPlan[]
) => {
  const [hydrated] = await hydrateActivities(repos, [source])
  const copyId = copyIds[source.id] ?? uuidV7()
  plans.push({ source: hydrated!, copyId, parentCopyId })
  for (const child of await repos.activities.children(source.id)) {
    if (plans.some((plan) => plan.source.id === child.id)) continue
    await planCopies(repos, child, copyId, copyIds, plans)
  }
}

const copiedOrigin = (row: ActivityRow, copyIds: ReadonlyMap<string, string>) => {
  const activityId = row.origin?.kind === "activity" ? copyIds.get(row.origin.activityId) : undefined
  return activityId
    ? { kind: "activity" as const, activityId, blockId: row.origin?.blockId ?? null }
    : null
}

// Copies the activity and all its sub-activities, down the whole tree. Lines and @-mentions
// in the copied bodies point at the copies. The copies start as To do with no due date;
// field values carry over as the plan. A copied sub-activity stays under the same parent.
export const duplicateActivity = (
  ctx: UseCaseContext,
  input: { id: string; copyIds?: Record<string, string> }
) =>
  ctx.withTransaction(async (repos) => {
    const source = await repos.activities.byId(input.id)
    if (!source) return null
    const plans: CopyPlan[] = []
    await planCopies(repos, source, source.parentId, input.copyIds ?? {}, plans)
    const copyIds = new Map(plans.map((plan) => [plan.source.id, plan.copyId]))
    const sourceOf = new Map(plans.map((plan) => [plan.copyId, plan.source.id]))

    const copyContent: WriteContent = async (inner, owner, activity) => {
      const sourceId = sourceOf.get(owner.id)
      const updates =
        sourceId === undefined
          ? []
          : (await inner.contentUpdates.list(ownerOf(sourceId))).map((row) => row.update)
      return updates.length === 0
        ? seedContent(inner, owner, activity)
        : appendOwnerContent(inner, owner, buildCopiedContentUpdate(updates, copyIds))
    }

    const copies: NewActivity[] = plans.map(({ source: row, copyId, parentCopyId }) => ({
      id: copyId,
      areaId: row.areaId,
      goalId: row.goalId,
      parentId: parentCopyId,
      typeId: row.typeId,
      fields: row.fields,
      dueDate: null,
      title: row.title,
      status: "todo",
      origin: copiedOrigin(row, copyIds),
      timer: row.timer,
      generated: row.generated,
      series: row.series,
    }))
    const created = await adoptInTx(
      repos,
      ctx.workspaceId,
      source.parentId === null ? [] : [source.parentId],
      () => insertActivities(repos, copies, copyContent)
    )
    const rewrite = (targetKey: MentionTargetKey): MentionTargetKey => {
      const copiedId = targetKey.startsWith("activity:")
        ? copyIds.get(targetKey.slice("activity:".length))
        : undefined
      return copiedId === undefined ? targetKey : `activity:${copiedId}`
    }
    for (const [sourceId, copyId] of copyIds) {
      await copyMentions(repos, `activity:${sourceId}`, `activity:${copyId}`, rewrite)
      await copyFileRefs(repos, `activity:${sourceId}`, `activity:${copyId}`)
    }
    return created[0] ?? null
  })

const subtreeOf = async (repos: Repos, id: string) => [
  id,
  ...(await descendantsOf(repos, id)).map((row) => row.id),
]

// Deleting hides the activity and everything under it behind one marker, as one tree. Timers
// running anywhere in it stop now, so Undo never counts the time it was gone; its time,
// content, values and run stay where they are for Undo to bring back.
export const deleteActivity = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activities.byId(input.id))) return null
    await catchUpInTx(repos, ctx.workspaceId, input.id)
    await splitOffInTx(repos, ctx.workspaceId, input.id)
    const subtree = await subtreeOf(repos, input.id)
    const deletedAt = parseUtc(now())
    await repos.timeEntries.closeOpenForActivities(subtree, deletedAt)
    await repos.deletions.mark(deletionKey("activity", input.id), deletedAt)
    return { id: input.id }
  })

// Values for choice options removed while the tree was hidden are dropped, as they were for
// every activity in view when the option went.
const revalidateFieldValues = async (repos: Repos, ids: readonly string[]) => {
  const values = await repos.activityFieldValues.listForActivities(ids)
  const fields = new Map(
    (await repos.activityFields.byIds([...new Set(values.map((value) => value.fieldId))])).map(
      (field) => [field.id, field]
    )
  )
  const updatedAt = parseUtc(now())
  for (const value of values) {
    const field = fields.get(value.fieldId)
    if (!field) continue
    const kept = keepValidValues([field], { [field.id]: value.value })[field.id]
    if (kept === undefined) {
      await repos.activityFieldValues.deleteOne(value.activityId, field.id)
    } else if (JSON.stringify(kept) !== JSON.stringify(value.value)) {
      await repos.activityFieldValues.upsert({
        activityId: value.activityId,
        fieldId: field.id,
        value: kept,
        updatedAt,
      })
    }
  }
}

// A run kept under the activity's id holds only what's still in the tree it heads.
const tidyOwnRun = async (repos: Repos, id: string, subtree: readonly string[]) => {
  const run = await repos.routineRuns.byIdIncludingDeleted(id)
  if (!run) return
  const inside = new Set(subtree)
  const keep = (each: string) => inside.has(each)
  const pick = <T>(record: Record<string, T>) =>
    Object.fromEntries(Object.entries(record).filter(([each]) => keep(each)))
  await repos.routineRuns.upsert({
    ...run,
    cursor: run.cursor !== null && keep(run.cursor) ? run.cursor : null,
    scopeId: run.scopeId !== null && keep(run.scopeId) ? run.scopeId : null,
    passed: run.passed.filter(keep),
    replay: run.replay.filter(keep),
    attemptFrom: pick(run.attemptFrom),
    joinedAt: pick(run.joinedAt),
  })
}

// Undo brings the whole tree back. Under a parent that's gone too it comes back at the top;
// under one still here it rejoins that routine, and a parent that was a leaf playing on its
// own is timed through it. Timers stopped by the delete stay stopped.
export const restoreActivity = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    const row = await repos.activities.byIdIncludingDeleted(input.id)
    if (!row || !(await repos.deletions.has(deletionKey("activity", input.id)))) return false
    const parentId =
      row.parentId !== null && (await repos.activities.byId(row.parentId)) ? row.parentId : null
    if (row.parentId !== null && parentId === null) {
      await repos.activities.detachIncludingDeleted(input.id, parseUtc(now()))
    }
    return adoptInTx(repos, ctx.workspaceId, parentId === null ? [] : [parentId], async () => {
      await repos.deletions.unmark(deletionKey("activity", input.id))
      const subtree = await subtreeOf(repos, input.id)
      await revalidateFieldValues(repos, subtree)
      if (parentId === null) {
        await tidyOwnRun(repos, input.id, subtree)
      } else {
        await rejoinInTx(repos, ctx.workspaceId, [input.id])
        await repos.routineRuns.deleteById(input.id)
      }
      return true
    })
  })

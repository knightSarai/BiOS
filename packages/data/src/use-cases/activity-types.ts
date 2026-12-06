import { now, parseUtc } from "@knight-os/core/datetime"
import { ConflictError } from "@knight-os/core/errors"
import { cleanStatusNames, type StatusNames, type TypeColor } from "../domain/activity-types"
import { sameCanonicalJson } from "../domain/canonical-json"
import type { ActivityStatus } from "../domain/status"
import { parseTimerConfig, type TimerConfig } from "../domain/timer"
import { checkTypeParent, subtypeIds } from "../domain/type-tree"
import type { ActivityTypeChanges, Repos } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { IdTakenError, TypeHasSubtypesError } from "./errors"
import { retimeInTx } from "./routines"
import { requireName, resolveFieldsOfType } from "./type-field-support"

export const listActivityTypes = (ctx: UseCaseContext) => ctx.repos.activityTypes.list()

export const getActivityType = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.activityTypes.byId(input.id)

export const listTypeFieldLinks = (ctx: UseCaseContext) => ctx.repos.activityTypeFields.list()

export const getTypeFields = (ctx: UseCaseContext, input: { typeId: string }) =>
  resolveFieldsOfType(ctx.repos, input.typeId)

export const getActivityTypeCount = (ctx: UseCaseContext, input: { typeId: string }) =>
  ctx.repos.activities.countByType(input.typeId)

export const getActivityTypeDetail = async (ctx: UseCaseContext, input: { id: string }) => {
  const type = await ctx.repos.activityTypes.byId(input.id)
  if (!type) return null
  const [fields, links, activityCount] = await Promise.all([
    resolveFieldsOfType(ctx.repos, input.id),
    ctx.repos.activityTypeFields.forType(input.id),
    ctx.repos.activities.countByType(input.id),
  ])
  return { type, fields, ownFieldIds: links.map((link) => link.fieldId), activityCount }
}

export const createActivityType = (
  ctx: UseCaseContext,
  input: {
    id?: string
    name: string
    color: TypeColor
    parentId?: string | null
    icon?: string | null
  }
) => {
  const id = input.id ?? uuidV7()
  const name = requireName(input.name, "type")
  const parentId = input.parentId ?? null

  return ctx.withTransaction(async (repos) => {
    if (await repos.activityTypes.existsIncludingDeleted(id)) throw new IdTakenError(id)
    checkTypeParent([...(await repos.activityTypes.list()), { id, parentId }], id, parentId)

    const timestamp = parseUtc(now())
    return repos.activityTypes.insert({
      id,
      workspaceId: ctx.workspaceId,
      parentId,
      name,
      color: input.color,
      icon: input.icon ?? null,
      statusNames: {},
      timer: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  })
}

export const updateActivityType = (
  ctx: UseCaseContext,
  input: {
    id: string
    name?: string
    color?: TypeColor
    icon?: string | null
    statusNames?: StatusNames
    timer?: TimerConfig | null
  }
) => {
  const changes: ActivityTypeChanges = {
    ...(input.name === undefined ? {} : { name: requireName(input.name, "type") }),
    ...(input.color === undefined ? {} : { color: input.color }),
    ...(input.icon === undefined ? {} : { icon: input.icon }),
    ...(input.statusNames === undefined
      ? {}
      : { statusNames: cleanStatusNames(input.statusNames) }),
    ...(input.timer === undefined
      ? {}
      : { timer: input.timer === null ? null : parseTimerConfig(input.timer) }),
    updatedAt: parseUtc(now()),
  }
  if (input.timer === undefined) return ctx.repos.activityTypes.update(input.id, changes)
  // A new timer lands on running routines as it is, as an activity's own timer edit does.
  return ctx.withTransaction((repos) =>
    retimeInTx(repos, ctx.workspaceId, () => repos.activityTypes.update(input.id, changes))
  )
}

export const setActivityTypeParent = (
  ctx: UseCaseContext,
  input: { id: string; parentId: string | null }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activityTypes.byId(input.id))) return null
    checkTypeParent(await repos.activityTypes.list(), input.id, input.parentId)
    return repos.activityTypes.update(input.id, {
      parentId: input.parentId,
      updatedAt: parseUtc(now()),
    })
  })

// Reads the stored names inside the transaction, so quick renames in a row don't overwrite each other.
export const renameActivityTypeStatus = (
  ctx: UseCaseContext,
  input: { id: string; status: ActivityStatus; name: string }
) =>
  ctx.withTransaction(async (repos) => {
    const type = await repos.activityTypes.byId(input.id)
    if (!type) return null
    return repos.activityTypes.update(input.id, {
      statusNames: cleanStatusNames({ ...type.statusNames, [input.status]: input.name }),
      updatedAt: parseUtc(now()),
    })
  })

// Everything deleting the type changes, binned activities included, so a confirmed delete
// can refuse when any of it moved since the preview.
export type ActivityTypeDeletionPlan = {
  typeId: string
  subtypeIds: string[]
  untyped: { id: string; live: boolean }[]
  unlinkedFieldIds: string[]
}

const planTypeDeletionInTx = async (repos: Repos, id: string) => {
  const type = await repos.activityTypes.byId(id)
  if (!type) return null
  const [types, typed, live, links] = await Promise.all([
    repos.activityTypes.list(),
    repos.activities.idsByTypeIncludingDeleted(id),
    repos.activities.idsByType(id),
    repos.activityTypeFields.forType(id),
  ])
  const liveIds = new Set(live)
  const plan: ActivityTypeDeletionPlan = {
    typeId: id,
    subtypeIds: subtypeIds(types, id).sort(),
    untyped: typed.map((activityId) => ({ id: activityId, live: liveIds.has(activityId) })),
    unlinkedFieldIds: links.map((link) => link.fieldId).sort(),
  }
  return { type, plan }
}

export const planActivityTypeDeletion = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => (await planTypeDeletionInTx(repos, input.id))?.plan ?? null)

export const deleteActivityType = (
  ctx: UseCaseContext,
  input: { id: string; expectedPlan?: ActivityTypeDeletionPlan }
) =>
  ctx.withTransaction(async (repos) => {
    const planned = await planTypeDeletionInTx(repos, input.id)
    if (!planned) return null
    if (planned.plan.subtypeIds.length > 0) throw new TypeHasSubtypesError(planned.type.name)
    if (input.expectedPlan && !sameCanonicalJson(input.expectedPlan, planned.plan)) {
      throw new ConflictError("The type changed since this delete was previewed. Preview it again.")
    }
    const timestamp = parseUtc(now())
    // Its activities keep their values and lose only the type.
    await repos.activities.clearType(input.id, timestamp)
    await repos.activityTypeFields.deleteForType(input.id)
    await repos.deletions.mark(deletionKey("activity_type", input.id), timestamp)
    return { id: input.id }
  })

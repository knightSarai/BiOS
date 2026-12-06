import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"
import { sameCanonicalJson } from "../domain/canonical-json"
import {
  byFieldName,
  kindHasOptions,
  revalidateValue,
  type FieldKind,
  type FieldOption,
  type FieldValue,
} from "../domain/fields"
import { compareSortKeys, keyBetween } from "../domain/sort-keys"
import type { Repos } from "../repositories"
import type { ActivityFieldRow } from "../schema/activity-types"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { FieldNameTakenError, IdTakenError } from "./errors"
import { requireName, resolveFieldsOfType } from "./type-field-support"

export type OptionInput = { id?: string; label: string }

export type NewField = {
  id?: string
  name: string
  kind: FieldKind
  options?: OptionInput[]
}

export type FieldUsage = Record<string, { typeIds: string[]; valueCount: number }>

const toOptions = (options: OptionInput[]): FieldOption[] =>
  options.reduce<FieldOption[]>((result, option) => {
    const id = option.id ?? uuidV7()
    const label = option.label.trim()
    return label === "" || result.some((kept) => kept.id === id)
      ? result
      : [...result, { id, label }]
  }, [])

const requireFreeName = async (repos: Repos, name: string, fieldId: string | null) => {
  const taken = (await repos.activityFields.list()).find(
    (row) => row.id !== fieldId && byFieldName(row, { name }) === 0
  )
  if (taken) throw new FieldNameTakenError(taken.name)
}

const insertField = async (repos: Repos, workspaceId: string, field: NewField) => {
  const id = field.id ?? uuidV7()
  const name = requireName(field.name, "field")
  if (await repos.activityFields.existsIncludingDeleted(id)) throw new IdTakenError(id)
  await requireFreeName(repos, name, null)

  const timestamp = parseUtc(now())
  return repos.activityFields.insert({
    id,
    workspaceId,
    name,
    kind: field.kind,
    options: kindHasOptions(field.kind) ? toOptions(field.options ?? []) : [],
    createdAt: timestamp,
    updatedAt: timestamp,
  })
}

const insertLink = async (repos: Repos, typeId: string, fieldId: string) => {
  if (!(await repos.activityTypes.byId(typeId))) {
    throw new NotFoundError("The type for this field does not exist.")
  }
  if (!(await repos.activityFields.byId(fieldId))) {
    throw new NotFoundError("That field does not exist.")
  }
  const resolved = await resolveFieldsOfType(repos, typeId)
  if (resolved.some((field) => field.id === fieldId)) return null

  const own = await repos.activityTypeFields.forType(typeId)
  const last = own.map((link) => link.sortKey).sort(compareSortKeys).at(-1) ?? null
  return repos.activityTypeFields.insertIfMissing({
    typeId,
    fieldId,
    sortKey: keyBetween(last, null),
    createdAt: parseUtc(now()),
  })
}

const sameValue = (a: FieldValue, b: FieldValue) => JSON.stringify(a) === JSON.stringify(b)

// Reads the stored options inside the transaction, so quick edits in a row don't overwrite each other.
const changeOptions = (
  ctx: UseCaseContext,
  fieldId: string,
  change: (options: FieldOption[]) => OptionInput[]
) =>
  ctx.withTransaction(async (repos) => {
    const field = await repos.activityFields.byId(fieldId)
    if (!field) return null
    if (!kindHasOptions(field.kind)) {
      throw new BadRequestError("Only choice fields have options.")
    }
    const timestamp = parseUtc(now())
    const changed = await repos.activityFields.update(fieldId, {
      options: toOptions(change(field.options)),
      updatedAt: timestamp,
    })
    if (!changed) return null

    for (const row of await repos.activityFieldValues.listForField(fieldId)) {
      const next = revalidateValue(changed, { [fieldId]: row.value })[fieldId]
      if (next === undefined) {
        await repos.activityFieldValues.deleteOne(row.activityId, fieldId)
      } else if (!sameValue(next, row.value)) {
        await repos.activityFieldValues.upsert({
          activityId: row.activityId,
          fieldId,
          value: next,
          updatedAt: timestamp,
        })
      }
    }
    return changed
  })

export const listActivityFields = async (ctx: UseCaseContext): Promise<ActivityFieldRow[]> =>
  (await ctx.repos.activityFields.list()).sort(byFieldName)

export const getActivityField = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.activityFields.byId(input.id)

export const createActivityField = (ctx: UseCaseContext, input: NewField) =>
  ctx.withTransaction((repos) => insertField(repos, ctx.workspaceId, input))

export const addFieldToType = (ctx: UseCaseContext, input: NewField & { typeId: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activityTypes.byId(input.typeId))) {
      throw new NotFoundError("The type for this field does not exist.")
    }
    const field = await insertField(repos, ctx.workspaceId, input)
    await insertLink(repos, input.typeId, field.id)
    return field
  })

export const linkFieldToType = (ctx: UseCaseContext, input: { typeId: string; fieldId: string }) =>
  ctx.withTransaction((repos) => insertLink(repos, input.typeId, input.fieldId))

// Activities keep their values; the field just stops showing for the type.
export const unlinkFieldFromType = (
  ctx: UseCaseContext,
  input: { typeId: string; fieldId: string }
) => ctx.repos.activityTypeFields.deleteLink(input.typeId, input.fieldId)

export const renameActivityField = (ctx: UseCaseContext, input: { fieldId: string; name: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.activityFields.byId(input.fieldId))) return null
    const name = requireName(input.name, "field")
    await requireFreeName(repos, name, input.fieldId)
    return repos.activityFields.update(input.fieldId, { name, updatedAt: parseUtc(now()) })
  })

export const setFieldOptions = (
  ctx: UseCaseContext,
  input: { fieldId: string; options: OptionInput[] }
) => changeOptions(ctx, input.fieldId, () => input.options)

export const addFieldOption = (
  ctx: UseCaseContext,
  input: { fieldId: string; id?: string; label: string }
) =>
  changeOptions(ctx, input.fieldId, (options) => [
    ...options,
    { id: input.id, label: input.label },
  ])

export const renameFieldOption = (
  ctx: UseCaseContext,
  input: { fieldId: string; optionId: string; label: string }
) =>
  changeOptions(ctx, input.fieldId, (options) =>
    options.map((option) =>
      option.id === input.optionId ? { ...option, label: input.label } : option
    )
  )

export const removeFieldOption = (
  ctx: UseCaseContext,
  input: { fieldId: string; optionId: string }
) =>
  changeOptions(ctx, input.fieldId, (options) =>
    options.filter((option) => option.id !== input.optionId)
  )

// The only way values go: the field is gone from every type and every activity.
// Every link and stored value deleting the field removes, binned activities included.
export type ActivityFieldDeletionPlan = {
  fieldId: string
  unlinkedTypes: { typeId: string; live: boolean }[]
  values: { activityId: string; live: boolean }[]
}

const planFieldDeletionInTx = async (repos: Repos, fieldId: string) => {
  if (!(await repos.activityFields.byId(fieldId))) return null
  const [links, types, stored, live] = await Promise.all([
    repos.activityTypeFields.forField(fieldId),
    repos.activityTypes.list(),
    repos.activityFieldValues.activityIdsForFieldIncludingDeleted(fieldId),
    repos.activityFieldValues.listForField(fieldId),
  ])
  const liveIds = new Set(live.map((row) => row.activityId))
  const liveTypeIds = new Set(types.map((type) => type.id))
  const plan: ActivityFieldDeletionPlan = {
    fieldId,
    unlinkedTypes: links.map((link) => ({ typeId: link.typeId, live: liveTypeIds.has(link.typeId) })),
    values: stored.map((activityId) => ({ activityId, live: liveIds.has(activityId) })),
  }
  return plan
}

export const planActivityFieldDeletion = (ctx: UseCaseContext, input: { fieldId: string }) =>
  ctx.withTransaction((repos) => planFieldDeletionInTx(repos, input.fieldId))

export const deleteActivityField = (
  ctx: UseCaseContext,
  input: { fieldId: string; expectedPlan?: ActivityFieldDeletionPlan }
) =>
  ctx.withTransaction(async (repos) => {
    const plan = await planFieldDeletionInTx(repos, input.fieldId)
    if (!plan) return null
    if (input.expectedPlan && !sameCanonicalJson(input.expectedPlan, plan)) {
      throw new ConflictError("The field changed since this delete was previewed. Preview it again.")
    }
    await repos.activityTypeFields.deleteForField(input.fieldId)
    await repos.activityFieldValues.deleteForField(input.fieldId)
    await repos.deletions.mark(deletionKey("activity_field", input.fieldId), parseUtc(now()))
    return { id: input.fieldId }
  })

export const getFieldUsage = async (ctx: UseCaseContext): Promise<FieldUsage> => {
  const [links, counts] = await Promise.all([
    ctx.repos.activityTypeFields.list(),
    ctx.repos.activityFieldValues.countByField(),
  ])
  const usage = new Map<string, FieldUsage[string]>()
  const entry = (fieldId: string) => {
    const found = usage.get(fieldId) ?? { typeIds: [], valueCount: 0 }
    usage.set(fieldId, found)
    return found
  }
  for (const link of links) entry(link.fieldId).typeIds.push(link.typeId)
  for (const { fieldId, valueCount } of counts) entry(fieldId).valueCount = valueCount
  return Object.fromEntries(usage)
}

export const getOptionValueCount = async (
  ctx: UseCaseContext,
  input: { fieldId: string; optionId: string }
) => {
  const rows = await ctx.repos.activityFieldValues.listForField(input.fieldId)
  return rows.filter((row) =>
    Array.isArray(row.value) ? row.value.includes(input.optionId) : row.value === input.optionId
  ).length
}

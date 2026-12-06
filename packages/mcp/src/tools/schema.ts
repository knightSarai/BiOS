import { z } from "zod"
import {
  addFieldToType,
  createActivityField,
  createActivityType,
  fieldKindSchema,
  getFieldUsage,
  kindHasOptions,
  linkFieldToType,
  renameActivityField,
  setActivityTypeParent,
  setFieldOptions,
  statusNamesSchema,
  unlinkFieldFromType,
  updateActivityType,
  type ActivityFieldRow,
  type ActivityTypeRow,
  type FieldOption,
} from "@knight-os/data"
import { atomically, type McpServerContext } from "../context"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError, scopeForbidden } from "../errors"
import { allowedAreaSet, assertCanManageSchema, isAllAreas } from "../policy"
import {
  loadSchemaLookups,
  resolveActivityField,
  resolveActivityType,
  type SchemaLookups,
} from "../resolvers"
import { colorInputSchema, nonEmpty, ref, timerInputSchema, toColor, toTimerConfig, typeRef } from "../shapes"

export const fieldRef = ref

const fieldOut = (field: ActivityFieldRow) => ({
  id: field.id,
  name: field.name,
  kind: field.kind,
  options: kindHasOptions(field.kind) ? field.options.map((option) => option.label) : undefined,
})

const typeOut = (
  type: ActivityTypeRow,
  lookups: SchemaLookups,
  activityCount?: number
) => {
  const own = new Set(
    lookups.links.filter((link) => link.typeId === type.id).map((link) => link.fieldId)
  )
  return {
    id: type.id,
    name: type.name,
    parentId: type.parentId,
    parent: type.parentId ? lookups.types.find((each) => each.id === type.parentId)?.name : undefined,
    color: type.color,
    icon: type.icon,
    statusNames: Object.keys(type.statusNames).length > 0 ? type.statusNames : undefined,
    timer: type.timer,
    activityCount,
    fields: lookups.fieldsOfType(type.id).map((field) => ({
      ...fieldOut(field),
      inherited: own.has(field.id) ? undefined : true,
    })),
  }
}

const inlineFieldSchema = z.strictObject({
  field: fieldRef.optional().describe("Existing field."),
  name: nonEmpty.optional(),
  kind: fieldKindSchema.optional(),
  options: z.array(nonEmpty).optional(),
})

const labelsToOptions = (labels: readonly string[], existing: readonly FieldOption[] = []) =>
  labels.map((label) => {
    const kept = existing.find((option) => option.label.toLowerCase() === label.toLowerCase())
    return kept ? { id: kept.id, label } : { label }
  })

const optionByRef = (field: ActivityFieldRow, ref: string) => {
  const option =
    field.options.find((candidate) => candidate.id === ref) ??
    field.options.find((candidate) => candidate.label.toLowerCase() === ref.trim().toLowerCase())
  if (option) return option
  throw new McpToolError("FIELD_OPTION_NOT_FOUND", `${field.name} has no option "${ref}".`, {
    details: { availableOptions: field.options.map((each) => each.label) },
  })
}

const optionsEditSchema = z
  .strictObject({
    set: z.array(nonEmpty).optional(),
    add: z.array(nonEmpty).optional(),
    remove: z.array(nonEmpty).optional().describe("Clears their values."),
    rename: z
      .array(z.strictObject({ from: nonEmpty, to: nonEmpty }))
      .optional(),
  })
  .describe("set alone, or add/remove/rename.")

type OptionsEdit = z.infer<typeof optionsEditSchema>

const editedOptions = (field: ActivityFieldRow, edit: OptionsEdit) => {
  const hasIncremental = edit.add || edit.remove || edit.rename
  if (edit.set && hasIncremental) {
    throw new McpToolError("INVALID_ARGUMENTS", "options.set can't be combined with add, remove or rename.", {
      nextStep: "Use set to replace every option, or add/remove/rename to change some.",
    })
  }
  if (edit.set) return labelsToOptions(edit.set, field.options)
  let options: { id?: string; label: string }[] = [...field.options]
  for (const removed of edit.remove ?? []) {
    const option = optionByRef(field, removed)
    options = options.filter((each) => each.id !== option.id)
  }
  for (const { from, to } of edit.rename ?? []) {
    const option = optionByRef(field, from)
    options = options.map((each) => (each.id === option.id ? { ...each, label: to } : each))
  }
  for (const label of edit.add ?? []) {
    if (!options.some((each) => each.label.toLowerCase() === label.toLowerCase())) {
      options.push({ label })
    }
  }
  return options
}

// Links an existing field, or creates and links a new one, for the inline fields[] of a type.
const linkInlineField = async (
  ctx: McpServerContext,
  typeId: string,
  input: z.infer<typeof inlineFieldSchema>
) => {
  const lookups = await loadSchemaLookups(ctx)
  if (input.field !== undefined) {
    const existing = await resolveActivityField(ctx, input.field, undefined, lookups)
    await linkFieldToType(ctx.useCaseContext, { typeId, fieldId: existing.id })
    return
  }
  const name = input.name
  if (!name) throw new McpToolError("INVALID_ARGUMENTS", "Each field needs field or name.")
  const existing = lookups.fields.find((field) => field.name.toLowerCase() === name.trim().toLowerCase())
  if (existing) {
    await linkFieldToType(ctx.useCaseContext, { typeId, fieldId: existing.id })
    return
  }
  if (!input.kind) {
    await resolveActivityField(ctx, name, undefined, lookups)
    return
  }
  await addFieldToType(ctx.useCaseContext, {
    typeId,
    name,
    kind: input.kind,
    options: input.options?.map((label) => ({ label })),
  })
}

// An area-scoped token counts only what its areas hold; workspace totals would tell it how
// much lives in areas it can't see.
export const countsInScope = async (ctx: McpServerContext, types: readonly ActivityTypeRow[]) => {
  const { repos } = ctx.useCaseContext
  const allowed = allowedAreaSet(ctx.scope)
  if (allowed === null) {
    const totals = await Promise.all(types.map((type) => repos.activities.countByType(type.id)))
    return { activities: new Map(types.map((type, index) => [type.id, totals[index] ?? 0])), values: null }
  }
  const visible = (await Promise.all([...allowed].map((areaId) => repos.activities.list({ areaId })))).flat()
  const activities = new Map<string, number>()
  for (const activity of visible) {
    if (activity.typeId) activities.set(activity.typeId, (activities.get(activity.typeId) ?? 0) + 1)
  }
  const values = new Map<string, number>()
  for (const value of await repos.activityFieldValues.listForActivities(visible.map((activity) => activity.id))) {
    values.set(value.fieldId, (values.get(value.fieldId) ?? 0) + 1)
  }
  return { activities, values }
}

export const registerSchemaTools = (register: ToolRegistrar) => {
  register({
    name: "save_activity_type",
    title: "Save activity type",
    description:
      "Create (name) or update an activity type, only when the user asked. fields[] links existing fields or creates new ones (name + kind).",
    access: "write",
    domain: "schema",
    available: (ctx) => ctx.scope.manageSchema,
    input: {
      type: typeRef.optional(),
      name: nonEmpty.optional(),
      color: colorInputSchema.optional(),
      icon: z.string().nullable().optional(),
      parent: typeRef.nullable().optional(),
      timer: timerInputSchema.nullable().optional().describe("Default for its activities."),
      statusNames: statusNamesSchema.optional().describe('Rename statuses, like {"progress": "Reading"}.'),
      fields: z.array(inlineFieldSchema).optional(),
    },
    run: async (args, ctx) => {
      assertCanManageSchema(ctx.scope)
      return atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        const parentId =
          args.parent === undefined
            ? undefined
            : args.parent === null
              ? null
              : (await resolveActivityType(tctx, args.parent)).id
        let type: ActivityTypeRow
        if (args.type) {
          type = await resolveActivityType(tctx, args.type)
          if (parentId !== undefined) await setActivityTypeParent(uc, { id: type.id, parentId })
        } else {
          if (!args.name) throw new McpToolError("INVALID_ARGUMENTS", "A new type needs a name.")
          type = await createActivityType(uc, {
            name: args.name,
            color: toColor(args.color ?? "chart-1"),
            icon: args.icon,
            parentId: parentId ?? null,
          })
        }
        const renamesType = args.type !== undefined && args.name !== undefined
        if (
          renamesType ||
          (args.type !== undefined && (args.color !== undefined || args.icon !== undefined)) ||
          args.statusNames !== undefined ||
          args.timer !== undefined
        ) {
          await updateActivityType(uc, {
            id: type.id,
            name: renamesType ? args.name : undefined,
            color: args.type && args.color !== undefined ? toColor(args.color) : undefined,
            icon: args.type ? args.icon : undefined,
            statusNames:
              args.statusNames === undefined ? undefined : { ...type.statusNames, ...args.statusNames },
            timer: args.timer === undefined ? undefined : args.timer && toTimerConfig(args.timer),
          })
        }
        for (const field of args.fields ?? []) await linkInlineField(tctx, type.id, field)
        const lookups = await loadSchemaLookups(tctx)
        const saved = lookups.types.find((each) => each.id === type.id)!
        const counts = await countsInScope(tctx, [saved])
        return { type: typeOut(saved, lookups, counts.activities.get(saved.id) ?? 0) }
      })
    },
  })

  register({
    name: "get_activity_schema",
    title: "Get activity schema",
    description:
      "Activity types (parent, color, icon, renamed statuses, default timer, activity count, fields) and every custom field (kind, options, types, value count).",
    access: "read",
    domain: "schema",
    input: {},
    run: async (_args, ctx) => {
      const [lookups, usage] = await Promise.all([loadSchemaLookups(ctx), getFieldUsage(ctx.useCaseContext)])
      const counts = await countsInScope(ctx, lookups.types)
      const typeName = (id: string) => lookups.types.find((type) => type.id === id)?.name ?? id
      return {
        types: lookups.types.map((type) => typeOut(type, lookups, counts.activities.get(type.id) ?? 0)),
        fields: lookups.fields.map((field) => ({
          ...fieldOut(field),
          types: (usage[field.id]?.typeIds ?? []).map(typeName),
          valueCount:
            counts.values === null ? (usage[field.id]?.valueCount ?? 0) : (counts.values.get(field.id) ?? 0),
        })),
      }
    },
  })

  register({
    name: "save_activity_field",
    title: "Save activity field",
    description:
      "Create (name, kind, options; rating is 1-5) or update a custom field (rename, options edits, linkTypes/unlinkTypes), only when the user asked.",
    access: "write",
    domain: "schema",
    available: (ctx) => ctx.scope.manageSchema,
    input: {
      field: fieldRef.optional(),
      name: nonEmpty.optional(),
      kind: fieldKindSchema.optional(),
      options: optionsEditSchema.optional(),
      linkTypes: z.array(typeRef).optional(),
      unlinkTypes: z.array(typeRef).optional(),
    },
    run: async (args, ctx) => {
      assertCanManageSchema(ctx.scope)
      return atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        let field: ActivityFieldRow
        if (args.field) {
          field = await resolveActivityField(tctx, args.field)
          if (args.kind !== undefined && args.kind !== field.kind) {
            throw new McpToolError("INVALID_ARGUMENTS", "A field's kind can't change.", {
              nextStep: "Ask the user whether to create a new field of the other kind instead.",
            })
          }
          if (args.name !== undefined && args.name !== field.name) {
            field = (await renameActivityField(uc, { fieldId: field.id, name: args.name })) ?? field
          }
          if (args.options) {
            const options = editedOptions(field, args.options)
            const kept = new Set(options.flatMap((option) => (option.id ? [option.id] : [])))
            if (!isAllAreas(tctx.scope) && field.options.some((option) => !kept.has(option.id))) {
              throw scopeForbidden(
                "Removing an option clears it on activities in every area, so it needs a token that covers all areas.",
                "Add or rename options instead, or tell the user to remove it in the app."
              )
            }
            field = (await setFieldOptions(uc, { fieldId: field.id, options })) ?? field
          }
        } else {
          if (!args.name || !args.kind) {
            throw new McpToolError("INVALID_ARGUMENTS", "A new field needs a name and a kind.")
          }
          if (args.options && (args.options.add || args.options.remove || args.options.rename)) {
            throw new McpToolError("INVALID_ARGUMENTS", "A new field takes options.set only.")
          }
          field = await createActivityField(uc, {
            name: args.name,
            kind: args.kind,
            options: args.options?.set?.map((label) => ({ label })),
          })
        }
        const lookups = await loadSchemaLookups(tctx)
        for (const typeRefValue of args.linkTypes ?? []) {
          const type = await resolveActivityType(tctx, typeRefValue, lookups)
          await linkFieldToType(uc, { typeId: type.id, fieldId: field.id })
        }
        for (const typeRefValue of args.unlinkTypes ?? []) {
          const type = await resolveActivityType(tctx, typeRefValue, lookups)
          await unlinkFieldFromType(uc, { typeId: type.id, fieldId: field.id })
        }
        const fresh = await uc.repos.activityFields.byId(field.id)
        const links = await uc.repos.activityTypeFields.forField(field.id)
        const typeName = (id: string) => lookups.types.find((type) => type.id === id)?.name ?? id
        return {
          field: {
            ...fieldOut(fresh ?? field),
            types: links.map((link) => typeName(link.typeId)),
          },
        }
      })
    },
  })
}

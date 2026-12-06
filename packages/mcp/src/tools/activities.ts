import { z } from "zod"
import {
  addSeries,
  changeActivityType,
  createActivities,
  duplicateActivity,
  fieldValueSchema,
  getEntityDocuments,
  hydrateActivities,
  hydrateActivity,
  listSubActivities,
  logActivityTime,
  moveActivityToArea,
  moveAllActivitiesToArea,
  renameActivity,
  secondsToValue,
  seriesSteps,
  setActivityDueDate,
  setActivityFieldValue,
  setActivityGoal,
  setActivityParent,
  setActivitySound,
  setActivityStatus,
  setActivityTimer,
  stepStatus,
  uuidV7,
  type ActivityRow,
  type ActivityStatus,
  type NewActivity,
  type TimerConfig,
  type TimerSound,
} from "@knight-os/data"
import { atomically, type McpServerContext } from "../context"
import { hasContentEdit, readContent, writeContent } from "../content-bridge"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError } from "../errors"
import {
  activitySummary,
  keyOfActivity,
  LEAN_ACTIVITY_OMIT,
  listItem,
  loadDirectory,
  paginate,
  toTable,
  urls,
  type Directory,
} from "../format"
import {
  activityIdsInScope,
  assertActivityTreeInScope,
  assertTreeInScope,
  isAreaAllowed,
  loadNotebookScope,
} from "../policy"
import {
  documentLocation,
  loadSchemaLookups,
  resolveActivity,
  resolveActivityField,
  resolveActivityType,
  resolveArea,
  resolveCivilDate,
  resolveFieldValues,
  resolveGoal,
  resolveUtcBound,
  toStoredFieldValue,
  type SchemaLookups,
} from "../resolvers"
import {
  activityRef,
  areaRef,
  compactShape,
  contentEditShape,
  fieldValuesSchema,
  goalRef,
  MAX_BODY_LENGTH,
  nonEmpty,
  pageShape,
  projectionShape,
  statusSchema,
  timerInputSchema,
  timerSoundSchema,
  toTimerConfig,
  typeRef,
  type TimerInput,
} from "../shapes"
import { recordedTimerSeconds, routineStateOf, toLoggedSpan } from "./timers"

const gapSchema = z.strictObject({
  title: z.string().optional(),
  durationSeconds: z.number().int().min(0).max(86_400).optional(),
  type: typeRef.optional(),
})

const seriesSchema = z
  .strictObject({
    repeat: z.number().int().min(2).max(50),
    gap: gapSchema.optional(),
  })
  .meta({ id: "series", description: "Numbered repeats (Bench Press 1..N) with rest gaps." })

const spanSchema = z.strictObject({
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  durationMinutes: z.number().positive().max(1440).optional(),
})

type ChildInput = {
  title: string
  type?: string
  status?: ActivityStatus
  dueDate?: string
  timer?: TimerInput
  fields?: Record<string, unknown>
  content?: string
  series?: z.infer<typeof seriesSchema>
  children?: ChildInput[]
}

const childSchema: z.ZodType<ChildInput> = z.lazy(() =>
  z.strictObject({
    title: nonEmpty,
    type: typeRef.optional(),
    status: statusSchema.optional(),
    dueDate: z.string().optional(),
    timer: timerInputSchema.optional(),
    fields: fieldValuesSchema.optional(),
    content: z.string().max(MAX_BODY_LENGTH).optional(),
    series: seriesSchema.optional(),
    children: z.array(childSchema).optional(),
  }).meta({ id: "child" })
)

type PlanContext = {
  ctx: McpServerContext
  lookups: SchemaLookups
  areaId: string
  goalId: string | null
  activities: NewActivity[]
  contents: { id: string; content: string }[]
}

const soundOf = (lookups: SchemaLookups, typeId: string | null, timer: TimerConfig | null): TimerSound =>
  timer?.sound ?? lookups.types.find((type) => type.id === typeId)?.timer?.sound ?? "none"

const typeIdOf = async (
  ctx: McpServerContext,
  lookups: SchemaLookups,
  ref: string | undefined | null
) => (ref ? (await resolveActivityType(ctx, ref, lookups)).id : null)

type Node = {
  title: string
  typeId: string | null
  status: ActivityStatus
  dueDate: string | null
  timer: TimerConfig | null
  fields: Record<string, unknown>
  series?: z.infer<typeof seriesSchema>
}

// A series is planned as the web form does: the activity holds the repeats and counts up
// through them; each repeat carries its plan (fields, due date) and gaps carry none.
const planNode = async (plan: PlanContext, node: Node, parentId: string | null, id = uuidV7()) => {
  const base = {
    areaId: plan.areaId,
    goalId: plan.goalId,
    typeId: node.typeId,
    dueDate: node.dueDate,
    origin: null,
  }
  if (!node.series) {
    plan.activities.push({
      ...base,
      id,
      parentId,
      title: node.title,
      status: node.status,
      fields: node.fields,
      timer: node.timer,
    })
    return id
  }
  const sound = soundOf(plan.lookups, node.typeId, node.timer)
  const gap = node.series.gap
  const gapTypeId = await typeIdOf(plan.ctx, plan.lookups, gap?.type)
  const steps = seriesSteps({
    title: node.title,
    timer: node.timer,
    typeId: node.typeId,
    repeat: node.series.repeat,
    gap: {
      title: gap?.title ?? "",
      duration: secondsToValue(gap?.durationSeconds ?? 0),
      typeId: gapTypeId,
      typeName: plan.lookups.types.find((type) => type.id === gapTypeId)?.name ?? null,
    },
    sound,
  })
  plan.activities.push({
    ...base,
    id,
    parentId,
    title: node.title,
    status: node.status,
    fields: node.fields,
    timer: { mode: "up", sound },
    series: true,
  })
  for (const step of steps) {
    const isGap = step.generated === "gap"
    plan.activities.push({
      ...base,
      id: uuidV7(),
      parentId: id,
      title: step.title,
      typeId: step.typeId,
      timer: step.timer,
      generated: step.generated,
      status: stepStatus(step, node.status),
      dueDate: isGap ? null : node.dueDate,
      fields: isGap ? {} : node.fields,
    })
  }
  return id
}

const planChild = async (plan: PlanContext, child: ChildInput, parentId: string) => {
  if (child.series && child.children?.length) {
    throw new McpToolError("INVALID_ARGUMENTS", `"${child.title}" can't have both series and children.`, {
      nextStep: "Use series for repeated sets, or children for distinct steps.",
    })
  }
  const typeId = await typeIdOf(plan.ctx, plan.lookups, child.type)
  const id = await planNode(
    plan,
    {
      title: child.title,
      typeId,
      status: child.status ?? "todo",
      dueDate: child.dueDate ? resolveCivilDate(plan.ctx, child.dueDate) : null,
      timer: child.timer ? toTimerConfig(child.timer) : null,
      fields: await resolveFieldValues(plan.ctx, typeId, child.fields ?? {}, plan.lookups),
      series: child.series,
    },
    parentId
  )
  if (child.content) plan.contents.push({ id, content: child.content })
  for (const grandchild of child.children ?? []) await planChild(plan, grandchild, id)
  return id
}

const createdRefs = async (ctx: McpServerContext, directory: Directory, ids: readonly string[]) => {
  const order = new Map(ids.map((id, index) => [id, index]))
  const rows = (await ctx.useCaseContext.repos.activities.byIds(ids)).toSorted(
    (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)
  )
  return rows.map((row) => ({ id: row.id, key: keyOfActivity(directory, row), title: row.title }))
}

// Sub-activities in areas outside the token's scope are left out, with everything under them.
const subActivityTree = async (ctx: McpServerContext, rootId: string, includeTree: boolean) => {
  const all = await listSubActivities(ctx.useCaseContext, { parentId: rootId })
  const inScope = await activityIdsInScope(ctx, all.map((row) => row.id))
  const rows = all.filter((row) => inScope.has(row.id))
  type Out = { id: string; key: string; title: string; status: string; details?: string; children?: Out[] }
  const toOut = (row: (typeof rows)[number]): Out => ({
    id: row.id,
    key: row.key,
    title: row.title,
    status: row.status,
    details: row.details || undefined,
  })
  if (!includeTree) return rows.filter((row) => row.parentId === rootId).map(toOut)
  const build = (parentId: string): Out[] =>
    rows
      .filter((row) => row.parentId === parentId)
      .map((row) => {
        const children = build(row.id)
        return children.length > 0 ? { ...toOut(row), children } : toOut(row)
      })
  return build(rootId)
}

const backlinksTo = async (ctx: McpServerContext, targetKey: `activity:${string}` | `document:${string}`) => {
  const { repos } = ctx.useCaseContext
  const notebook = await loadNotebookScope(ctx)
  const out: { kind: string; id: string; title: string }[] = []
  for (const link of await repos.mentions.backlinksTo(targetKey)) {
    const [kind, id] = [link.sourceKey.slice(0, link.sourceKey.indexOf(":")), link.sourceKey.slice(link.sourceKey.indexOf(":") + 1)]
    if (kind === "document") {
      const document = await repos.documents.byId(id)
      if (document && notebook.canSeeDocument(document)) {
        out.push({ kind, id, title: document.title })
      }
    } else {
      const activity = await repos.activities.byId(id)
      if (activity && isAreaAllowed(ctx.scope, activity.areaId)) out.push({ kind, id, title: activity.title })
    }
  }
  return out
}

export const inScopeEntityDocuments = async (
  ctx: McpServerContext,
  owner: { kind: "area" | "activity" | "goal"; id: string }
) => {
  const documents = await getEntityDocuments(ctx.useCaseContext, { owner })
  const notebook = await loadNotebookScope(ctx)
  return [...documents.inFolder, ...documents.attached]
    .filter((document) => notebook.canSeeDocument(document))
    .map((document) => ({
      id: document.id,
      title: document.title,
      path: documentLocation(document, notebook).path,
      url: urls.document(ctx, document.id),
    }))
}

const moveTreeToArea = async (ctx: McpServerContext, id: string, areaId: string) => {
  const descendants = await assertTreeInScope(ctx, id)
  for (const each of [id, ...descendants.map((row) => row.id)]) {
    await moveActivityToArea(ctx.useCaseContext, { id: each, areaId })
  }
}

const crossAreaParent = () =>
  new McpToolError("INVALID_ARGUMENTS", "A sub-activity must be in the same area as its parent.", {
    nextStep: "Pick a parent in the same area, or move the activity to the parent's area (omit area) first.",
  })

// Parent and child always share an area; resolves the parent a write would leave the activity with.
const assertSameAreaAsParent = async (ctx: McpServerContext, parentId: string | null, areaId: string) => {
  if (parentId === null) return
  const parent = await ctx.useCaseContext.repos.activities.byId(parentId)
  if (parent && parent.areaId !== areaId) throw crossAreaParent()
}

const MAX_PLANNED_NODES = 200
const MAX_PLANNED_DEPTH = 10

const plannedNodes = (node: { series?: { repeat: number }; children?: ChildInput[] }): number =>
  1 +
  (node.series ? node.series.repeat * 2 : 0) +
  (node.children ?? []).reduce((sum, child) => sum + plannedNodes(child), 0)

const plannedDepth = (children: readonly ChildInput[] | undefined): number =>
  children && children.length > 0 ? 1 + Math.max(...children.map((child) => plannedDepth(child.children))) : 0

// Checked before the write transaction opens, so an oversized plan never holds the database.
const assertPlanBounds = (input: { series?: { repeat: number }; children?: ChildInput[] }) => {
  if (plannedDepth(input.children) > MAX_PLANNED_DEPTH) {
    throw new McpToolError("INVALID_ARGUMENTS", `children nest more than ${MAX_PLANNED_DEPTH} levels deep.`, {
      nextStep: "Flatten the plan, or create the deeper steps in a second call.",
    })
  }
  if (plannedNodes(input) > MAX_PLANNED_NODES) {
    throw new McpToolError("INVALID_ARGUMENTS", `This plan creates more than ${MAX_PLANNED_NODES} activities.`, {
      nextStep: "Split it across several calls, or use fewer series repeats.",
    })
  }
}

const setFieldValues = async (
  ctx: McpServerContext,
  activity: ActivityRow,
  values: Record<string, unknown>,
  lookups: SchemaLookups
) => {
  const typeFields = lookups.fieldsOfType(activity.typeId)
  for (const [ref, value] of Object.entries(values)) {
    const field = await resolveActivityField(ctx, ref, typeFields, lookups)
    await setActivityFieldValue(ctx.useCaseContext, {
      id: activity.id,
      fieldId: field.id,
      value: fieldValueSchema.nullable().parse(toStoredFieldValue(field, value)),
    })
  }
}

const reload = async (ctx: McpServerContext, id: string) => {
  const row = await hydrateActivity(ctx.useCaseContext.repos, await ctx.useCaseContext.repos.activities.byId(id))
  if (!row) throw new McpToolError("ACTIVITY_NOT_FOUND", "The activity is gone.")
  return row
}

const childOverrideSchema = z.strictObject({
  matchTitle: nonEmpty.describe("Copied step to change."),
  title: nonEmpty.optional(),
  fields: fieldValuesSchema.optional().describe("Also set on series repeats."),
  timer: timerInputSchema.nullable().optional(),
})

export const registerActivityTools = (register: ToolRegistrar) => {
  register({
    name: "list_activities",
    title: "List activities",
    description:
      "Find activities, top-level and open by default, by area, goal, type, status, parent, dates or title query. Check before creating to avoid duplicates.",
    access: "read",
    domain: "activities",
    input: {
      area: areaRef.optional(),
      goal: goalRef.optional(),
      type: typeRef.optional(),
      status: z.union([statusSchema, z.array(statusSchema)]).optional(),
      parent: activityRef.optional().describe("Its direct sub-activities."),
      dueAfter: z.string().optional().describe("Inclusive."),
      dueBefore: z.string().optional().describe("Inclusive."),
      updatedAfter: z.string().optional(),
      query: z.string().optional(),
      includeDone: z.boolean().optional().describe("Also done and canceled."),
      includeSubActivities: z.boolean().optional(),
      ...projectionShape,
      ...compactShape,
      ...pageShape,
    },
    run: async (args, ctx) => {
      const lookups = await loadSchemaLookups(ctx)
      const directory = await loadDirectory(ctx, lookups)
      const areaId = args.area ? (await resolveArea(ctx, args.area)).id : null
      const goalId = args.goal ? (await resolveGoal(ctx, args.goal)).id : null
      const typeId = args.type ? (await resolveActivityType(ctx, args.type, lookups)).id : null
      const parentId = args.parent ? (await resolveActivity(ctx, args.parent)).id : null
      const statuses = args.status === undefined ? null : [args.status].flat()
      const dueAfter = args.dueAfter ? resolveCivilDate(ctx, args.dueAfter) : null
      const dueBefore = args.dueBefore ? resolveCivilDate(ctx, args.dueBefore) : null
      const updatedAfter = args.updatedAfter ? resolveUtcBound(ctx, args.updatedAfter) : null
      const query = args.query?.trim().toLowerCase()
      const records = (await ctx.useCaseContext.repos.activities.list(areaId ? { areaId } : {})).filter(
        (row) =>
          isAreaAllowed(ctx.scope, row.areaId) &&
          (goalId === null || row.goalId === goalId) &&
          (typeId === null || row.typeId === typeId) &&
          (parentId !== null
            ? row.parentId === parentId
            : args.includeSubActivities || row.parentId === null) &&
          (statuses !== null
            ? statuses.includes(row.status)
            : args.includeDone || (row.status !== "done" && row.status !== "canceled")) &&
          (dueAfter === null || (row.dueDate !== null && row.dueDate >= dueAfter)) &&
          (dueBefore === null || (row.dueDate !== null && row.dueDate <= dueBefore)) &&
          (updatedAfter === null || row.updatedAt >= updatedAfter) &&
          (!query || row.title.toLowerCase().includes(query))
      )
      const sorted = records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const page = paginate(sorted, args)
      const rows = await hydrateActivities(ctx.useCaseContext.repos, page.items)
      const items = rows.map((row) => listItem(activitySummary(ctx, directory, row), args.fields, LEAN_ACTIVITY_OMIT))
      const { items: _items, ...paging } = page
      if (!args.compact) return { ...paging, items }
      // Every tool takes the key, so a table row needs no id beside it unless asked for.
      const keepId = args.fields?.includes("id") ?? false
      const tableItems = items.map(({ id, ...rest }) => (keepId || rest.key === undefined ? { id, ...rest } : rest))
      return { ...toTable(tableItems), ...paging }
    },
  })

  register({
    name: "get_activity",
    title: "Get activity",
    description:
      "An activity: fields by name, Markdown body with contentHead, sub-activities (includeTree for all levels), documents and backlinks; includeRoutine adds timer state.",
    access: "read",
    domain: "activities",
    input: {
      activity: activityRef,
      includeContent: z.boolean().optional().describe("Default true."),
      includeBlockIds: z.boolean().optional().describe("For block patches."),
      includeTree: z.boolean().optional(),
      includeRoutine: z.boolean().optional(),
    },
    run: async (args, ctx) => {
      const activity = await resolveActivity(ctx, args.activity)
      const directory = await loadDirectory(ctx, await loadSchemaLookups(ctx))
      const content =
        args.includeContent === false
          ? null
          : await readContent(ctx, { kind: "activity", id: activity.id }, { includeBlockIds: args.includeBlockIds })
      const [subActivities, documents, backlinks, routine] = await Promise.all([
        subActivityTree(ctx, activity.id, args.includeTree ?? false),
        inScopeEntityDocuments(ctx, { kind: "activity", id: activity.id }),
        backlinksTo(ctx, `activity:${activity.id}`),
        args.includeRoutine ? routineStateOf(ctx, activity.id) : Promise.resolve(null),
      ])
      return {
        activity: activitySummary(ctx, directory, activity),
        content: content?.markdown,
        contentHead: content?.contentHead,
        unsupportedSchema: content?.unsupportedSchema || undefined,
        subActivities: subActivities.length > 0 ? subActivities : undefined,
        documents: documents.length > 0 ? documents : undefined,
        backlinks: backlinks.length > 0 ? backlinks : undefined,
        routine,
      }
    },
  })

  register({
    name: "save_activity",
    title: "Save activity",
    description:
      "Create (omit id) or update an activity; omitted fields stay, null clears. children[] adds sub-activities, each optionally a series {repeat, gap} of sets with rest timers. logged[] records time spent. Body via content or patch[].",
    access: "write",
    domain: "activities",
    input: {
      id: activityRef.optional(),
      area: areaRef.optional(),
      title: nonEmpty.optional(),
      type: typeRef.nullable().optional(),
      goal: goalRef.nullable().optional(),
      parent: activityRef.nullable().optional().describe("null: top-level."),
      status: statusSchema.optional(),
      dueDate: z.string().nullable().optional(),
      timer: timerInputSchema.nullable().optional(),
      sound: timerSoundSchema.optional(),
      fields: fieldValuesSchema.optional(),
      series: seriesSchema.optional(),
      children: z.array(childSchema).max(100).optional(),
      logged: z.array(spanSchema).max(50).optional().describe("Time already spent."),
      ...contentEditShape,
    },
    run: async (args, ctx) => {
      assertPlanBounds(args)
      return atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        const lookups = await loadSchemaLookups(tctx)
        const directory = await loadDirectory(tctx, lookups)
        let activity: ActivityRow
        const created: string[] = []
        if (args.id === undefined) {
          if (!args.title) {
            throw new McpToolError("INVALID_ARGUMENTS", "A new activity needs a title.")
          }
          const parent = args.parent ? await resolveActivity(tctx, args.parent) : null
          if (parent) await assertActivityTreeInScope(tctx, parent.id)
          const area = args.area || !parent ? await resolveArea(tctx, args.area) : null
          if (parent && area && parent.areaId !== area.id) throw crossAreaParent()
          const areaId = area?.id ?? parent!.areaId
          const goalId = args.goal ? (await resolveGoal(tctx, args.goal)).id : (parent?.goalId ?? null)
          const plan: PlanContext = { ctx: tctx, lookups, areaId, goalId, activities: [], contents: [] }
          const typeId = await typeIdOf(plan.ctx, plan.lookups, args.type)
          if (args.series && args.children?.length) {
            throw new McpToolError("INVALID_ARGUMENTS", "Use series or children, not both.")
          }
          const id = await planNode(plan, {
            title: args.title,
            typeId,
            status: args.status ?? "todo",
            dueDate: args.dueDate ? resolveCivilDate(tctx, args.dueDate) : null,
            timer: args.timer ? toTimerConfig(args.timer) : null,
            fields: await resolveFieldValues(tctx, typeId, args.fields ?? {}, lookups),
            series: args.series,
          }, parent?.id ?? null)
          for (const child of args.children ?? []) await planChild(plan, child, id)
          const logged = (args.logged ?? []).map((span) => ({ activityId: id, ...toLoggedSpan(tctx, span) }))
          await createActivities(uc, { activities: plan.activities, logged })
          created.push(...plan.activities.map((each) => each.id!))
          for (const each of plan.contents) {
            await writeContent(tctx, { kind: "activity", id: each.id }, { content: each.content })
          }
          if (args.sound) await setActivitySound(uc, { id, sound: args.sound })
          activity = await reload(tctx, id)
        } else {
          activity = await resolveActivity(tctx, args.id)
          const id = activity.id
          const touchesTree =
            args.area !== undefined ||
            args.parent !== undefined ||
            args.status !== undefined ||
            args.timer !== undefined ||
            (args.children?.length ?? 0) > 0
          if (touchesTree) await assertActivityTreeInScope(tctx, id)
          if (args.series) {
            throw new McpToolError("INVALID_ARGUMENTS", "series is for new activities.", {
              nextStep: "Use add_activity_series to add repeats under an existing activity.",
            })
          }
          const targetArea = args.area ? (await resolveArea(tctx, args.area)).id : activity.areaId
          const targetParent =
            args.parent === undefined
              ? activity.parentId
              : args.parent === null
                ? null
                : (await resolveActivity(tctx, args.parent)).id
          if (args.parent !== undefined && targetParent !== null) {
            await assertActivityTreeInScope(tctx, targetParent)
          }
          await assertSameAreaAsParent(tctx, targetParent, targetArea)
          if (targetArea !== activity.areaId) await moveTreeToArea(tctx, id, targetArea)
          if (args.title !== undefined) await renameActivity(uc, { id, title: args.title })
          if (args.type !== undefined) {
            await changeActivityType(uc, { id, typeId: await typeIdOf(tctx, lookups, args.type) })
          }
          if (args.goal !== undefined) {
            await setActivityGoal(uc, { id, goalId: args.goal === null ? null : (await resolveGoal(tctx, args.goal)).id })
          }
          if (args.parent !== undefined) await setActivityParent(uc, { id, parentId: targetParent })
          if (args.dueDate !== undefined) {
            await setActivityDueDate(uc, { id, dueDate: args.dueDate === null ? null : resolveCivilDate(tctx, args.dueDate) })
          }
          if (args.timer !== undefined) {
            await setActivityTimer(uc, { id, timer: args.timer === null ? null : toTimerConfig(args.timer) })
          }
          if (args.sound !== undefined) await setActivitySound(uc, { id, sound: args.sound })
          if (args.fields) await setFieldValues(tctx, await reload(tctx, id), args.fields, lookups)
          if (args.children?.length) {
            const plan: PlanContext = {
              ctx: tctx,
              lookups,
              areaId: (await reload(tctx, id)).areaId,
              goalId: activity.goalId,
              activities: [],
              contents: [],
            }
            for (const child of args.children) await planChild(plan, child, id)
            await createActivities(uc, { activities: plan.activities })
            created.push(...plan.activities.map((each) => each.id!))
            for (const each of plan.contents) {
              await writeContent(tctx, { kind: "activity", id: each.id }, { content: each.content })
            }
          }
          if (args.logged?.length) {
            await logActivityTime(uc, {
              sessions: args.logged.map((span) => ({ activityId: id, ...toLoggedSpan(tctx, span) })),
            })
          }
          if (args.status !== undefined) await setActivityStatus(uc, { id, status: args.status })
          activity = await reload(tctx, id)
        }
        const contentResult = hasContentEdit(args)
          ? await writeContent(tctx, { kind: "activity", id: activity.id }, args)
          : null
        const saved = await reload(tctx, activity.id)
        const others = created.filter((each) => each !== saved.id)
        return {
          activity: activitySummary(tctx, directory, saved),
          contentHead: contentResult?.contentHead,
          created: others.length > 0 ? await createdRefs(tctx, directory, others) : undefined,
        }
      })
    },
  })

  register({
    name: "add_activity_series",
    title: "Add activity series",
    description:
      "Add numbered repeats (Title 1..N) with optional rest gaps under an activity, like 3 sets of an exercise.",
    access: "write",
    domain: "activities",
    input: {
      parent: activityRef,
      title: nonEmpty,
      repeat: z.number().int().min(2).max(50),
      gap: gapSchema.optional(),
      type: typeRef.optional(),
      timer: timerInputSchema.optional().describe("Each repeat's timer."),
      fields: fieldValuesSchema.optional(),
      status: statusSchema.optional(),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const parent = await resolveActivity(tctx, args.parent)
        await assertActivityTreeInScope(tctx, parent.id)
        const lookups = await loadSchemaLookups(tctx)
        const directory = await loadDirectory(tctx, lookups)
        const plan: PlanContext = {
          ctx: tctx,
          lookups,
          areaId: parent.areaId,
          goalId: parent.goalId,
          activities: [],
          contents: [],
        }
        const typeId = await typeIdOf(plan.ctx, plan.lookups, args.type)
        const holderId = await planNode(plan, {
          title: args.title,
          typeId,
          status: args.status ?? "todo",
          dueDate: parent.dueDate,
          timer: args.timer ? toTimerConfig(args.timer) : null,
          fields: await resolveFieldValues(tctx, typeId, args.fields ?? {}, lookups),
          series: { repeat: args.repeat, gap: args.gap },
        }, parent.id)
        const [holder, ...repeats] = plan.activities
        if (!holder) throw new McpToolError("INTERNAL_ERROR", "The series could not be planned.")
        const { parentId: _holderParent, series: _series, generated: _generated, ...holderRow } = holder
        await addSeries(tctx.useCaseContext, {
          parentId: parent.id,
          holder: { ...holderRow, id: holderId },
          repeats: repeats.map(({ parentId: _parentId, ...repeat }) => repeat),
        })
        const steps = await subActivityTree(tctx, parent.id, true)
        return { parent: activitySummary(tctx, directory, await reload(tctx, parent.id)), subActivities: steps }
      }),
  })

  register({
    name: "duplicate_activity",
    title: "Duplicate activity",
    description:
      "Copy an activity with its sub-activity tree, fields and timers, applying title, dueDate, area, goal, fields and childOverrides (tweak copied steps) in the same call.",
    access: "write",
    domain: "activities",
    input: {
      activity: activityRef,
      title: nonEmpty.optional(),
      dueDate: z.string().nullable().optional().describe('"today", "tomorrow" or YYYY-MM-DD.'),
      area: areaRef.optional(),
      goal: goalRef.nullable().optional(),
      fields: fieldValuesSchema.optional(),
      childOverrides: z.array(childOverrideSchema).max(100).optional(),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        const source = await resolveActivity(tctx, args.activity)
        const lookups = await loadSchemaLookups(tctx)
        const directory = await loadDirectory(tctx, lookups)
        const sourceIds = [source.id, ...(await assertTreeInScope(tctx, source.id)).map((row) => row.id)]
        const copyIds = Object.fromEntries(sourceIds.map((id) => [id, uuidV7()]))
        const copy = await duplicateActivity(uc, { id: source.id, copyIds })
        if (!copy) throw new McpToolError("ACTIVITY_NOT_FOUND", "The activity is gone.")
        const copies = Object.values(copyIds)
        if (args.area) {
          const area = await resolveArea(tctx, args.area)
          if (area.id !== source.areaId) await moveTreeToArea(tctx, copy.id, area.id)
        }
        if (args.goal !== undefined) {
          const goalId = args.goal === null ? null : (await resolveGoal(tctx, args.goal)).id
          for (const id of copies) await setActivityGoal(uc, { id, goalId })
        }
        if (args.title) await renameActivity(uc, { id: copy.id, title: args.title })
        if (args.dueDate !== undefined) {
          await setActivityDueDate(uc, {
            id: copy.id,
            dueDate: args.dueDate === null ? null : resolveCivilDate(tctx, args.dueDate),
          })
        }
        if (args.fields) await setFieldValues(tctx, await reload(tctx, copy.id), args.fields, lookups)
        const unmatched: string[] = []
        for (const override of args.childOverrides ?? []) {
          const rows = await hydrateActivities(uc.repos, await uc.repos.activities.byIds(copies))
          const matches = rows.filter(
            (row) => row.id !== copy.id && row.title.toLowerCase() === override.matchTitle.toLowerCase()
          )
          if (matches.length === 0) unmatched.push(override.matchTitle)
          for (const match of matches) {
            const repeats = rows.filter((row) => row.parentId === match.id && row.generated === "step")
            if (override.fields) {
              for (const row of [match, ...repeats]) await setFieldValues(tctx, row, override.fields, lookups)
            }
            if (override.timer !== undefined) {
              const timer = override.timer === null ? null : toTimerConfig(override.timer)
              for (const row of repeats.length > 0 ? repeats : [match]) {
                await setActivityTimer(uc, { id: row.id, timer })
              }
            }
            if (override.title) await renameActivity(uc, { id: match.id, title: override.title })
          }
        }
        if (unmatched.length > 0) {
          throw new McpToolError("CHILD_NOT_FOUND", `No copied sub-activity is called ${unmatched.map((title) => `"${title}"`).join(", ")}.`, {
            nextStep: "Nothing was copied. Use get_activity with includeTree to see the step titles, then retry.",
            details: { subActivities: await subActivityTree(tctx, source.id, true) },
          })
        }
        return {
          activity: activitySummary(tctx, directory, await reload(tctx, copy.id)),
          copiedFrom: { id: source.id, key: keyOfActivity(directory, source) },
          subActivities: await subActivityTree(tctx, copy.id, true),
        }
      }),
  })

  register({
    name: "move_activity",
    title: "Move activity",
    description:
      "Reparent an activity (parent null for top-level) and/or move it with its sub-activities to area; or move every activity out of moveAllFromArea into area.",
    access: "write",
    domain: "activities",
    input: {
      activity: activityRef.optional(),
      parent: activityRef.nullable().optional(),
      area: areaRef.optional(),
      moveAllFromArea: areaRef.optional(),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const directory = await loadDirectory(tctx, await loadSchemaLookups(tctx))
        if (args.moveAllFromArea) {
          if (!args.area) throw new McpToolError("INVALID_ARGUMENTS", "moveAllFromArea needs area to move into.")
          const [from, to] = [await resolveArea(tctx, args.moveAllFromArea), await resolveArea(tctx, args.area)]
          const moved = await moveAllActivitiesToArea(tctx.useCaseContext, { fromAreaId: from.id, toAreaId: to.id })
          return { moved: moved.length, from: from.name, to: to.name }
        }
        if (!args.activity) throw new McpToolError("INVALID_ARGUMENTS", "Pass activity, or moveAllFromArea.")
        const activity = await resolveActivity(tctx, args.activity)
        await assertActivityTreeInScope(tctx, activity.id)
        const targetArea = args.area ? (await resolveArea(tctx, args.area)).id : activity.areaId
        const targetParent =
          args.parent === undefined
            ? activity.parentId
            : args.parent === null
              ? null
              : (await resolveActivity(tctx, args.parent)).id
        if (args.parent !== undefined && targetParent !== null) {
          await assertActivityTreeInScope(tctx, targetParent)
        }
        await assertSameAreaAsParent(tctx, targetParent, targetArea)
        if (targetArea !== activity.areaId) await moveTreeToArea(tctx, activity.id, targetArea)
        if (args.parent !== undefined) {
          await setActivityParent(tctx.useCaseContext, { id: activity.id, parentId: targetParent })
        }
        return { activity: activitySummary(tctx, directory, await reload(tctx, activity.id)) }
      }),
  })

  register({
    name: "complete_activity",
    title: "Complete activity",
    description:
      "Set status (default done). recordTime: true keeps the live timer's pending time; otherwise it is discarded and returned for log_time.",
    access: "write",
    domain: "activities",
    idempotent: true,
    input: {
      activity: activityRef,
      status: statusSchema.optional(),
      recordTime: z.boolean().optional(),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const activity = await resolveActivity(tctx, args.activity)
        await assertTreeInScope(tctx, activity.id)
        const recordedBefore = args.recordTime ? await recordedTimerSeconds(tctx, activity.id) : 0
        const result = await setActivityStatus(tctx.useCaseContext, {
          id: activity.id,
          status: args.status ?? "done",
          recordTime: args.recordTime,
        })
        if (!result) throw new McpToolError("ACTIVITY_NOT_FOUND", "The activity is gone.")
        const recordedSeconds = args.recordTime
          ? (await recordedTimerSeconds(tctx, activity.id)) - recordedBefore
          : 0
        const directory = await loadDirectory(tctx, await loadSchemaLookups(tctx))
        return {
          activity: activitySummary(tctx, directory, result.activity),
          recordedMinutes: recordedSeconds > 0 ? Math.round(recordedSeconds / 6) / 10 : undefined,
          discardedTime:
            result.discarded.length > 0
              ? result.discarded.map((span) => ({
                  activityId: span.activityId,
                  seconds: Math.round(span.seconds),
                  endedAt: span.endedAt,
                }))
              : undefined,
        }
      }),
  })
}

import {
  activityKey,
  type ActivityFieldRow,
  type ActivityRow,
  type AreaRow,
  type FieldValues,
  type GoalRow,
} from "@knight-os/data"
import type { McpServerContext } from "./context"
import { isAllAreas, isAreaAllowed } from "./policy"
import { toReadableFieldValue, type SchemaLookups } from "./resolvers"

const base = (ctx: McpServerContext) =>
  `${ctx.appBaseUrl.replace(/\/+$/, "")}/${ctx.workspace.slug}`

export const urls = {
  activity: (ctx: McpServerContext, id: string) => `${base(ctx)}/activities/${id}`,
  area: (ctx: McpServerContext, id: string) => `${base(ctx)}/areas/${id}`,
  document: (ctx: McpServerContext, id: string) => `${base(ctx)}/documents/${id}`,
  goal: (ctx: McpServerContext, id: string) => `${base(ctx)}/goals/${id}`,
}

export const readableFields = (
  values: FieldValues,
  fields: readonly ActivityFieldRow[]
): Record<string, unknown> | undefined => {
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const value = values[field.id]
    if (value !== undefined) out[field.name] = toReadableFieldValue(field, value)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export type Directory = {
  areas: ReadonlyMap<string, AreaRow>
  goals: ReadonlyMap<string, GoalRow>
  lookups: SchemaLookups
  // Each activity's area, for area-scoped tokens only: a parent in another area stays unnamed.
  activityAreas: ReadonlyMap<string, string> | null
}

export const loadDirectory = async (
  ctx: McpServerContext,
  lookups: SchemaLookups
): Promise<Directory> => {
  const { repos } = ctx.useCaseContext
  const [areas, goals, activities] = await Promise.all([
    repos.areas.list(),
    ctx.scope.includeGoals ? repos.goals.list() : Promise.resolve([]),
    isAllAreas(ctx.scope) ? Promise.resolve(null) : repos.activities.list(),
  ])
  return {
    areas: new Map(areas.map((area) => [area.id, area])),
    goals: new Map(goals.map((goal) => [goal.id, goal])),
    lookups,
    activityAreas: activities && new Map(activities.map((row) => [row.id, row.areaId])),
  }
}

export const keyOfActivity = (directory: Directory, row: Pick<ActivityRow, "areaId" | "number">) =>
  activityKey(directory.areas.get(row.areaId)?.key ?? "?", row.number)

const parentIdInScope = (ctx: McpServerContext, directory: Directory, row: ActivityRow) => {
  if (row.parentId === null || directory.activityAreas === null) return row.parentId
  const areaId = directory.activityAreas.get(row.parentId)
  return areaId !== undefined && isAreaAllowed(ctx.scope, areaId) ? row.parentId : null
}

const fieldsShownOn = (directory: Directory, row: ActivityRow) => {
  const typeFields = directory.lookups.fieldsOfType(row.typeId)
  const onType = new Set(typeFields.map((field) => field.id))
  const held = directory.lookups.fields.filter(
    (field) => !onType.has(field.id) && field.id in row.fields
  )
  return [...typeFields, ...held]
}

export const activitySummary = (ctx: McpServerContext, directory: Directory, row: ActivityRow) => {
  const type = row.typeId ? directory.lookups.types.find((each) => each.id === row.typeId) : null
  const goal = row.goalId ? directory.goals.get(row.goalId) : null
  return {
    id: row.id,
    key: keyOfActivity(directory, row),
    title: row.title,
    status: row.status,
    area: directory.areas.get(row.areaId)?.name,
    areaId: row.areaId,
    type: type?.name,
    typeId: row.typeId,
    goal: goal?.title,
    goalId: ctx.scope.includeGoals ? row.goalId : null,
    parentId: parentIdInScope(ctx, directory, row),
    dueDate: row.dueDate,
    timer: row.timer,
    series: row.series || null,
    generated: row.generated,
    fields: readableFields(row.fields, fieldsShownOn(directory, row)),
    completedAt: row.completedAt,
    updatedAt: row.updatedAt,
    url: urls.activity(ctx, row.id),
  }
}

export const project = <T extends Record<string, unknown>>(
  item: T,
  fields: readonly string[] | undefined
) => {
  if (!fields || fields.length === 0) return item
  const keep = new Set(["id", "key", ...fields])
  return Object.fromEntries(Object.entries(item).filter(([key]) => keep.has(key)))
}

// What a list item leaves out unless fields[] asks for it: the get_ tool returns all of it.
export const listItem = <T extends Record<string, unknown>>(
  item: T,
  fields: readonly string[] | undefined,
  omitByDefault: readonly (keyof T & string)[]
) => {
  if (fields && fields.length > 0) return project(item, fields)
  const omit = new Set<string>(omitByDefault)
  return Object.fromEntries(Object.entries(item).filter(([key]) => !omit.has(key)))
}

export const LEAN_ACTIVITY_OMIT = ["url", "areaId", "typeId", "goalId", "updatedAt"] as const

const isSet = (value: unknown) => value !== null && value !== undefined

// Column names once instead of on every row; a column no row sets is left out.
export const toTable = (items: readonly Record<string, unknown>[]) => {
  const columns: string[] = []
  for (const item of items) {
    for (const [key, value] of Object.entries(item)) {
      if (isSet(value) && !columns.includes(key)) columns.push(key)
    }
  }
  return {
    columns,
    rows: items.map((item) => columns.map((column) => (isSet(item[column]) ? item[column] : null))),
  }
}

const DEFAULT_LIMIT = 50

export const paginate = <T>(items: readonly T[], input: { limit?: number; cursor?: string }) => {
  const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0
  const limit = input.limit ?? DEFAULT_LIMIT
  const page = items.slice(offset, offset + limit)
  const nextOffset = offset + page.length
  return {
    items: page,
    total: items.length,
    ...(nextOffset < items.length ? { nextCursor: String(nextOffset) } : {}),
  }
}

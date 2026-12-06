import {
  addCivilDays,
  endOfDayUtc,
  isCivilDate,
  localDateTimeToUtc,
  now,
  parseIsoInstant,
  parseUtc,
  startOfDayUtc,
  toLocalDate,
  utcPlusSeconds,
  type UtcDatetime,
} from "@knight-os/core/datetime"
import {
  byFieldName,
  hydrateActivity,
  indexFolders,
  pathTo,
  resolveTypeFields,
  ROOT_FOLDER_ID,
  type ActivityFieldRow,
  type ActivityRow,
  type AreaRow,
  type DocumentRow,
  type FieldValue,
  type FolderRow,
  type GoalRow,
} from "@knight-os/data"
import { timezoneOf, type McpServerContext } from "./context"
import { McpToolError } from "./errors"
import { assertGoalsAllowed, isAreaAllowed, loadNotebookScope, type NotebookScope } from "./policy"

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

const areaChoice = (area: AreaRow) => ({ id: area.id, key: area.key, name: area.name })

export const listAllowedAreas = async (ctx: McpServerContext) =>
  (await ctx.useCaseContext.repos.areas.list()).filter((area) =>
    isAreaAllowed(ctx.scope, area.id)
  )

export const resolveArea = async (ctx: McpServerContext, ref?: string | null) => {
  const areas = await listAllowedAreas(ctx)
  if (ref === undefined || ref === null || ref.trim() === "") {
    const [only] = areas
    if (areas.length === 1 && only) return only
    throw new McpToolError("AREA_REQUIRED", "Say which area this belongs in.", {
      nextStep: "Pick one of availableAreas from the user's request, or ask the user which area.",
      details: { availableAreas: areas.map(areaChoice) },
    })
  }
  const found =
    areas.find((area) => area.id === ref) ??
    areas.find((area) => same(area.key, ref)) ??
    areas.find((area) => same(area.name, ref))
  if (found) return found
  throw new McpToolError("AREA_NOT_FOUND", `No area matches "${ref}".`, {
    nextStep: "Use one of availableAreas, or ask the user which area they mean.",
    details: { requested: ref, availableAreas: areas.map(areaChoice) },
  })
}

const ACTIVITY_KEY = /^([A-Za-z]{2,5})-(\d+)$/

const activityNotFound = (ref: string) =>
  new McpToolError("ACTIVITY_NOT_FOUND", `No activity matches "${ref}".`, {
    nextStep:
      "Use list_activities (with query) to find the activity, or ask the user which one they mean.",
    details: { requested: ref },
  })

const findActivityRecord = async (ctx: McpServerContext, ref: string) => {
  const { repos } = ctx.useCaseContext
  const key = ACTIVITY_KEY.exec(ref.trim())
  if (key) {
    const area = await repos.areas.byKey(key[1]!.toUpperCase())
    if (!area) return null
    const number = Number(key[2])
    return (
      (await repos.activities.list({ areaId: area.id })).find((row) => row.number === number) ??
      null
    )
  }
  return repos.activities.byId(ref)
}

// Activities outside the token's areas read exactly like ones that don't exist.
export const resolveActivity = async (ctx: McpServerContext, ref: string): Promise<ActivityRow> => {
  const record = await findActivityRecord(ctx, ref)
  if (!record || !isAreaAllowed(ctx.scope, record.areaId)) throw activityNotFound(ref)
  const hydrated = await hydrateActivity(ctx.useCaseContext.repos, record)
  if (!hydrated) throw activityNotFound(ref)
  return hydrated
}

export const resolveDeletedActivity = async (ctx: McpServerContext, id: string) => {
  const row = await ctx.useCaseContext.repos.activities.byIdIncludingDeleted(id)
  if (!row || !isAreaAllowed(ctx.scope, row.areaId)) throw activityNotFound(id)
  return row
}

export type SchemaLookups = Awaited<ReturnType<typeof loadSchemaLookups>>

export const loadSchemaLookups = async (ctx: McpServerContext) => {
  const { repos } = ctx.useCaseContext
  const [types, links, library] = await Promise.all([
    repos.activityTypes.list(),
    repos.activityTypeFields.list(),
    repos.activityFields.list(),
  ])
  const fields = library.sort(byFieldName)
  const fieldsOfType = (typeId: string | null) =>
    typeId === null ? [] : resolveTypeFields(types, links, fields, typeId)
  return { types, links, fields, fieldsOfType }
}

const typeChoices = (lookups: SchemaLookups) =>
  lookups.types.map((type) => ({
    id: type.id,
    name: type.name,
    fields: lookups.fieldsOfType(type.id).map((field) => field.name),
  }))

export const resolveActivityType = async (
  ctx: McpServerContext,
  ref: string,
  lookups?: SchemaLookups
) => {
  const loaded = lookups ?? (await loadSchemaLookups(ctx))
  const found =
    loaded.types.find((type) => type.id === ref) ??
    loaded.types.find((type) => same(type.name, ref))
  if (found) return found
  throw new McpToolError("ACTIVITY_TYPE_NOT_FOUND", `No activity type is called "${ref}".`, {
    nextStep: `Do not invent or silently create a type. Ask the user whether to create a new '${ref}' activity type (via save_activity_type), use one of availableTypes, or create a plain untyped activity.`,
    details: { requested: ref, availableTypes: typeChoices(loaded) },
  })
}

export const resolveActivityField = async (
  ctx: McpServerContext,
  ref: string,
  typeFields?: readonly ActivityFieldRow[],
  lookups?: SchemaLookups
) => {
  const loaded = lookups ?? (await loadSchemaLookups(ctx))
  const pool = loaded.fields
  const found =
    pool.find((field) => field.id === ref) ?? pool.find((field) => same(field.name, ref))
  if (found) return found
  const suggested = typeFields && typeFields.length > 0 ? typeFields : pool
  throw new McpToolError("ACTIVITY_FIELD_NOT_FOUND", `No custom field is called "${ref}".`, {
    nextStep: `Do not invent a field. Use one of availableFields, or ask the user whether to create a '${ref}' field (via save_activity_field).`,
    details: {
      requested: ref,
      availableFields: suggested.map((field) => ({ id: field.id, name: field.name, kind: field.kind })),
    },
  })
}

const optionIdFor = (field: ActivityFieldRow, ref: string) => {
  const option =
    field.options.find((candidate) => candidate.id === ref) ??
    field.options.find((candidate) => same(candidate.label, ref))
  if (option) return option.id
  throw new McpToolError(
    "FIELD_OPTION_NOT_FOUND",
    `${field.name} has no option "${ref}".`,
    {
      nextStep: `Use one of availableOptions, or ask the user whether to add '${ref}' to ${field.name} (save_activity_field with options.add).`,
      details: {
        field: field.name,
        requested: ref,
        availableOptions: field.options.map((option) => option.label),
      },
    }
  )
}

// Choice values are given by label or id and stored as option ids.
export const toStoredFieldValue = (field: ActivityFieldRow, value: unknown): unknown => {
  if (value === null || value === undefined) return null
  if (field.kind === "choice" && typeof value === "string") return optionIdFor(field, value)
  if (field.kind === "multiChoice") {
    const refs = Array.isArray(value) ? value : [value]
    return refs.map((ref) => (typeof ref === "string" ? optionIdFor(field, ref) : ref))
  }
  return value
}

export const toReadableFieldValue = (field: ActivityFieldRow, value: FieldValue) => {
  const label = (id: string) => field.options.find((option) => option.id === id)?.label ?? id
  if (field.kind === "choice" && typeof value === "string") return label(value)
  if (field.kind === "multiChoice" && Array.isArray(value)) return value.map(label)
  return value
}

// Field values keyed by field id or name, as the model writes them, to stored values by id.
export const resolveFieldValues = async (
  ctx: McpServerContext,
  typeId: string | null,
  values: Record<string, unknown>,
  lookups: SchemaLookups
) => {
  const typeFields = lookups.fieldsOfType(typeId)
  const stored: Record<string, unknown> = {}
  for (const [ref, value] of Object.entries(values)) {
    const field = await resolveActivityField(ctx, ref, typeFields, lookups)
    stored[field.id] = toStoredFieldValue(field, value)
  }
  return stored
}

const goalChoice = (goal: GoalRow) => ({ id: goal.id, title: goal.title, status: goal.status })

export const resolveGoal = async (ctx: McpServerContext, ref: string) => {
  assertGoalsAllowed(ctx.scope)
  const goals = await ctx.useCaseContext.repos.goals.list()
  const byId = goals.find((goal) => goal.id === ref)
  if (byId) return byId
  const matches = goals.filter((goal) => same(goal.title, ref))
  const [only] = matches
  if (matches.length === 1 && only) return only
  if (matches.length > 1) {
    throw new McpToolError("GOAL_AMBIGUOUS", `Several goals are called "${ref}".`, {
      nextStep: "Ask the user which goal they mean, then pass its id.",
      details: { candidates: matches.map(goalChoice) },
    })
  }
  throw new McpToolError("GOAL_NOT_FOUND", `No goal is called "${ref}".`, {
    nextStep: "Use list_goals to find it, or ask the user whether to create it with save_goal.",
    details: { requested: ref },
  })
}

const documentNotFound = (ref: string) =>
  new McpToolError("DOCUMENT_NOT_FOUND", `No document matches "${ref}".`, {
    nextStep: "Use list_documents (with query) to find it, or ask the user which document they mean.",
    details: { requested: ref },
  })

export const documentPath = (document: Pick<DocumentRow, "folderId">, notebook: NotebookScope) =>
  pathTo(document.folderId, notebook.byId).map((folder) => folder.name)

export const ATTACHED_PATH = "(attached)"

// A document reached only through an attachment keeps the folder it sits in to itself: its
// name and id belong to whatever owns that folder.
export const documentLocation = (
  document: Pick<DocumentRow, "folderId">,
  notebook: NotebookScope
): { path: string; folderId?: string } =>
  notebook.canSeeFolder(document.folderId)
    ? { path: documentPath(document, notebook).join(" / ") || "/", folderId: document.folderId }
    : { path: ATTACHED_PATH }

export const resolveDocument = async (
  ctx: McpServerContext,
  ref: string,
  notebook?: NotebookScope
): Promise<DocumentRow> => {
  const scope = notebook ?? (await loadNotebookScope(ctx))
  const { repos } = ctx.useCaseContext
  const byId = await repos.documents.byId(ref)
  if (byId) {
    if (scope.canSeeDocument(byId)) return byId
    throw documentNotFound(ref)
  }
  const matches = (await repos.documents.list()).filter(
    (document) => same(document.title, ref) && scope.canSeeDocument(document)
  )
  const [only] = matches
  if (matches.length === 1 && only) return only
  if (matches.length > 1) {
    throw new McpToolError("DOCUMENT_AMBIGUOUS", `Several documents are called "${ref}".`, {
      nextStep: "Ask the user which document they mean, then pass its id.",
      details: {
        candidates: matches.map((document) => ({
          id: document.id,
          title: document.title,
          path: documentLocation(document, scope).path,
        })),
      },
    })
  }
  throw documentNotFound(ref)
}

const folderPath = (folder: FolderRow, byId: ReadonlyMap<string, FolderRow>) =>
  pathTo(folder.id, byId)
    .map((each) => each.name)
    .join("/")

// Accepts an id, a name, or a slash path like "Projects/Bios"; "/" is the top of the notebook.
export const resolveFolder = async (
  ctx: McpServerContext,
  ref: string,
  notebook?: NotebookScope
): Promise<{ id: string; name: string }> => {
  const scope = notebook ?? (await loadNotebookScope(ctx))
  const trimmed = ref.trim()
  if (trimmed === "/" || trimmed === ROOT_FOLDER_ID) return { id: ROOT_FOLDER_ID, name: "/" }
  const visible = scope.folders.filter((folder) => scope.canSeeFolder(folder.id))
  const byId = indexFolders(scope.folders)
  const normalizedPath = trimmed.replace(/^\/+|\/+$/g, "")
  const byIdMatch = visible.find((folder) => folder.id === trimmed)
  if (byIdMatch) return byIdMatch
  const pathMatches = visible.filter((folder) => same(folderPath(folder, byId), normalizedPath))
  const matches =
    pathMatches.length > 0 ? pathMatches : visible.filter((folder) => same(folder.name, trimmed))
  const [only] = matches
  if (matches.length === 1 && only) return only
  if (matches.length > 1) {
    throw new McpToolError("FOLDER_AMBIGUOUS", `Several folders are called "${ref}".`, {
      nextStep: "Pass the folder's full path (like Projects/Bios) or its id.",
      details: {
        candidates: matches.map((folder) => ({ id: folder.id, path: folderPath(folder, byId) })),
      },
    })
  }
  throw new McpToolError("FOLDER_NOT_FOUND", `No folder matches "${ref}".`, {
    nextStep: "Use get_notebook_tree to see the folders, or ask the user where it should go.",
    details: { requested: ref },
  })
}

const RELATIVE_DAYS = /^([+-])P(\d{1,5})([DW])$/i

export const todayIn = (ctx: McpServerContext) => toLocalDate(now(), timezoneOf(ctx))

export const resolveCivilDate = (ctx: McpServerContext, input: string) => {
  const value = input.trim().toLowerCase()
  const today = todayIn(ctx)
  if (value === "today") return today
  if (value === "yesterday") return addCivilDays(today, -1)
  if (value === "tomorrow") return addCivilDays(today, 1)
  const relative = RELATIVE_DAYS.exec(value)
  if (relative) {
    const days = Number(relative[2]) * (relative[3]!.toUpperCase() === "W" ? 7 : 1)
    return addCivilDays(today, relative[1] === "-" ? -days : days)
  }
  if (isCivilDate(input.trim())) return input.trim()
  throw new McpToolError("INVALID_DATE", `"${input}" is not a date.`, {
    nextStep: 'Use "today", "yesterday", "tomorrow", a YYYY-MM-DD date, or an offset like -P1D.',
  })
}

const RELATIVE_DURATION = /^([+-])P(?:(\d{1,5})W)?(?:(\d{1,5})D)?(?:T(?:(\d{1,5})H)?(?:(\d{1,5})M)?)?$/i

const LOOKS_LIKE_DURATION = /^[+-]P/i

const durationSeconds = (match: RegExpExecArray) => {
  const [, , weeks, days, hours, minutes] = match
  return (
    Number(weeks ?? 0) * 7 * 86400 +
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60
  )
}

const LOCAL_DATETIME = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)$/i

// An instant: "now", an RFC 3339 timestamp (Z or +10:00), a bare local date-time read in the
// workspace's zone, a date (its start or end there), or an offset from now like -P7D or -PT2H.
export const resolveUtcBound = (
  ctx: McpServerContext,
  input: string,
  edge: "start" | "end" = "start"
): UtcDatetime => {
  const value = input.trim()
  if (value.toLowerCase() === "now") return parseUtc(now())
  const zone = timezoneOf(ctx)
  if (LOOKS_LIKE_DURATION.test(value)) {
    const relative = RELATIVE_DURATION.exec(value)
    if (relative && /\d/.test(value)) {
      const seconds = durationSeconds(relative)
      return utcPlusSeconds(relative[1] === "-" ? -seconds : seconds)
    }
    throw new McpToolError("INVALID_TIME", `"${input}" is not an offset.`, {
      nextStep:
        "Write offsets as -P7D, -P2W or -PT2H30M: days and weeks before T, hours and minutes after it, at most 5 digits each. -P1M is not a month; use a YYYY-MM-DD date instead.",
    })
  }
  if (isCivilDate(value) || ["today", "yesterday", "tomorrow"].includes(value.toLowerCase())) {
    const date = resolveCivilDate(ctx, value)
    return parseUtc(edge === "start" ? startOfDayUtc(date, zone) : endOfDayUtc(date, zone))
  }
  const local = LOCAL_DATETIME.exec(value)
  if (local && isCivilDate(local[1]!)) return localDateTimeToUtc(local[1]!, local[2]!, zone)
  try {
    return parseIsoInstant(value)
  } catch {
    throw new McpToolError("INVALID_TIME", `"${input}" is not a time.`, {
      nextStep: `Use RFC 3339 like 2026-12-06T09:30:00Z or 2026-12-06T09:30:00+10:00, a local time like 2026-12-06T09:30 (read in ${zone}), a YYYY-MM-DD date, "now", or an offset like -P7D or -PT2H.`,
    })
  }
}

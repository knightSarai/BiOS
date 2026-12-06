import { z } from "zod"
import {
  addCivilDays,
  addSeconds,
  now,
  parseUtc,
  secondsBetween,
  startOfDayUtc,
  toLocalDate,
  type UtcDatetime,
} from "@knight-os/core/datetime"
import {
  activityKey,
  applyRoutineAction,
  effectiveEndOf,
  faceOf,
  getActiveRoutine,
  getRoutineState,
  logActivityTime,
  nextOpenAfter,
  nodesOf,
  sessionOf,
  toSeconds,
  uuidV7,
  type RoutineAction,
  type RoutineNode,
  type Run,
  type TimeEntryRow,
} from "@knight-os/data"
import { atomically, timezoneOf, type McpServerContext } from "../context"
import type { ToolRegistrar } from "../define-tool"
import { keyOfActivity, loadDirectory, toTable, type Directory } from "../format"
import { McpToolError, scopeForbidden } from "../errors"
import {
  allowedAreaSet,
  assertActivityTreeInScope,
  assertNoTimerOutsideScope,
  descendantRecords,
  isActivityTreeInScope,
  isAreaAllowed,
} from "../policy"
import {
  loadSchemaLookups,
  resolveActivity,
  resolveActivityType,
  resolveArea,
  resolveGoal,
  resolveUtcBound,
} from "../resolvers"
import { activityRef, areaRef, compactShape, goalRef, typeRef } from "../shapes"

type Session = ReturnType<typeof sessionOf>

const UPCOMING = 5

const round = (seconds: number) => Math.round(seconds)

const nowSeconds = () => toSeconds(parseUtc(now()))

const statusIn = (run: Run, id: string) => {
  if (run.canceled.includes(id)) return "canceled"
  if (run.done.includes(id)) return "done"
  if (run.passed.includes(id)) return "passed"
  return undefined
}

type Keys = ReadonlyMap<string, string>

// A routine's keys, and which of its steps sit in the token's areas: steps in other areas are
// left out of every view of it.
type RoutineView = { keys: Keys; inScope: (id: string) => boolean }

const viewOf = async (ctx: McpServerContext, root: RoutineNode): Promise<RoutineView> => {
  const { repos } = ctx.useCaseContext
  const [rows, areas] = await Promise.all([
    repos.activities.byIds(nodesOf(root).map((node) => node.id)),
    repos.areas.list(),
  ])
  const areaKeys = new Map(areas.map((area) => [area.id, area.key]))
  const allowed = new Set(rows.filter((row) => isAreaAllowed(ctx.scope, row.areaId)).map((row) => row.id))
  return {
    keys: new Map(rows.map((row) => [row.id, activityKey(areaKeys.get(row.areaId) ?? "?", row.number)])),
    inScope: (id) => allowed.has(id),
  }
}

const isWholeRoutineInScope = (root: RoutineNode, view: RoutineView) =>
  nodesOf(root).every((node) => view.inScope(node.id))

const stepOut = (node: RoutineNode, run: Run, at: number, keys: Keys) => {
  const face = faceOf(node, run, at)
  return {
    id: node.id,
    key: keys.get(node.id),
    title: node.title,
    timer: node.timer.mode === "down" ? `countdown ${node.timer.seconds}s` : "stopwatch",
    elapsedSeconds: round(face.elapsed),
    remainingSeconds: face.remaining === null ? null : round(face.remaining),
    generated: node.generated,
    state: statusIn(run, node.id),
  }
}

export const sessionSnapshot = (session: Session, view: RoutineView) => {
  const { keys, inScope } = view
  const upcoming: { id: string; key: string | undefined; title: string }[] = []
  let leaf = session.next
  while (leaf && upcoming.length < UPCOMING) {
    if (inScope(leaf.node.id)) {
      upcoming.push({ id: leaf.node.id, key: keys.get(leaf.node.id), title: leaf.node.title })
    }
    leaf = nextOpenAfter(session.scoped, session.run, leaf.node.id)
  }
  const leaves = session.leaves.filter((each) => inScope(each.node.id))
  const current = session.current && inScope(session.current.node.id) ? session.current : null
  return {
    phase: session.phase,
    root: { id: session.root.id, key: keys.get(session.root.id), title: session.root.title },
    scope:
      session.scope && inScope(session.scope.id)
        ? { id: session.scope.id, key: keys.get(session.scope.id), title: session.scope.title }
        : null,
    current: current ? stepOut(current.node, session.run, session.now, keys) : null,
    position: current ? leaves.indexOf(current) + 1 : leaves.length,
    totalSteps: leaves.length,
    upcoming,
  }
}

const isRootAllowed = async (ctx: McpServerContext, rootId: string) => {
  const allowed = allowedAreaSet(ctx.scope)
  if (allowed === null) return true
  const row = await ctx.useCaseContext.repos.activities.byId(rootId)
  return row !== null && allowed.has(row.areaId)
}

// A timer running in an area this token can't see reads as no timer at all.
export const activeTimerSummary = async (ctx: McpServerContext) => {
  const active = await getActiveRoutine(ctx.useCaseContext)
  if (!active || !(await isActivityTreeInScope(ctx, active.root.id))) return { active: false }
  const session = sessionOf(active.root, active.run, nowSeconds(), uuidV7)
  return { active: true, ...sessionSnapshot(session, await viewOf(ctx, session.root)) }
}

const treeOut = (node: RoutineNode, run: Run, at: number, view: RoutineView): Record<string, unknown> => {
  const children = node.children.filter((child) => view.inScope(child.id))
  return {
    ...stepOut(node, run, at, view.keys),
    ...(children.length > 0 ? { children: children.map((child) => treeOut(child, run, at, view)) } : {}),
  }
}

export const routineStateOf = async (ctx: McpServerContext, activityId: string) => {
  await assertActivityTreeInScope(ctx, activityId)
  const state = await getRoutineState(ctx.useCaseContext, { activityId })
  if (!state || !(await isRootAllowed(ctx, state.root.id))) return null
  const session = sessionOf(state.root, state.run, nowSeconds(), uuidV7)
  const view = await viewOf(ctx, session.root)
  return {
    ...sessionSnapshot(session, view),
    tree: treeOut(session.root, session.run, session.now, view),
    stepCount: nodesOf(session.root).filter((node) => view.inScope(node.id)).length,
  }
}

const TIMER_ACTIONS = [
  "play",
  "playAll",
  "playOnly",
  "pause",
  "next",
  "prev",
  "lap",
  "jumpTo",
  "widen",
  "toggleDone",
  "startOver",
  "sync",
] as const

const STARTS_TIMER = new Set(["play", "playAll", "playOnly", "jumpTo", "widen", "startOver"])

const toAction = (action: (typeof TIMER_ACTIONS)[number], stepId: string | null): RoutineAction => {
  const needStep = () => {
    if (stepId === null) {
      throw new McpToolError("STEP_REQUIRED", `${action} needs a step.`, {
        nextStep: "Pass step (a sub-activity id or key from get_routine_state).",
      })
    }
    return stepId
  }
  switch (action) {
    case "play":
    case "playAll":
    case "pause":
    case "next":
    case "prev":
    case "lap":
    case "widen":
    case "startOver":
    case "sync":
      return { kind: action }
    case "playOnly":
    case "jumpTo":
    case "toggleDone":
      return { kind: action, id: needStep() }
  }
}

const SESSION_INPUT = z.strictObject({
  activity: activityRef,
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  durationMinutes: z.number().positive().max(1440).optional(),
})

type SessionInput = z.infer<typeof SESSION_INPUT>

export const toLoggedSpan = (ctx: McpServerContext, input: Omit<SessionInput, "activity">) => {
  const hasStart = input.startedAt !== undefined
  const hasEnd = input.endedAt !== undefined
  const minutes = input.durationMinutes
  if (hasStart && hasEnd && minutes !== undefined) {
    throw new McpToolError("INVALID_ARGUMENTS", "Pass two of startedAt, endedAt and durationMinutes.")
  }
  if (!hasStart && minutes === undefined) {
    throw new McpToolError("INVALID_ARGUMENTS", "A session needs startedAt or durationMinutes.", {
      nextStep: "Pass durationMinutes (ending now or at endedAt), or startedAt with endedAt.",
    })
  }
  if (hasStart && minutes !== undefined) {
    const startedAt = resolveUtcBound(ctx, input.startedAt!, "start")
    return { startedAt, endedAt: addSeconds(startedAt, minutes * 60) }
  }
  const endedAt = hasEnd ? resolveUtcBound(ctx, input.endedAt!, "end") : parseUtc(now())
  const startedAt =
    minutes !== undefined ? addSeconds(endedAt, -minutes * 60) : resolveUtcBound(ctx, input.startedAt!, "start")
  return { startedAt, endedAt }
}

const entrySeconds = (entry: TimeEntryRow, at: UtcDatetime, from?: UtcDatetime, to?: UtcDatetime) => {
  const end = effectiveEndOf(entry) ?? at
  const start = from && entry.startedAt < from ? from : entry.startedAt
  const stop = to && end > to ? to : end
  return Math.max(0, secondsBetween(start, stop))
}

// The activity and its sub-activities in the token's areas.
const idsInScopeUnder = async (ctx: McpServerContext, activityId: string) => [
  activityId,
  ...(await descendantRecords(ctx, activityId))
    .filter((row) => isAreaAllowed(ctx.scope, row.areaId))
    .map((row) => row.id),
]

export const recordedTimerSeconds = async (ctx: McpServerContext, activityId: string) => {
  const ids = await idsInScopeUnder(ctx, activityId)
  const at = parseUtc(now())
  return (await ctx.useCaseContext.repos.timeEntries.listForActivities(ids))
    .filter((entry) => entry.source === "timer" && entry.recording === "recorded")
    .reduce((sum, entry) => sum + entrySeconds(entry, at), 0)
}

// An entry's time inside [from, to], cut at each midnight in the workspace's zone, so a
// session across midnight counts toward both days, and a DST day keeps its 23 or 25 hours.
export const splitByLocalDay = (
  entry: Pick<TimeEntryRow, "startedAt" | "endedAt" | "reconciledEnd">,
  at: UtcDatetime,
  from: UtcDatetime,
  to: UtcDatetime,
  zone: string
) => {
  const end = effectiveEndOf(entry) ?? at
  const stop = end > to ? to : end
  let cursor = entry.startedAt < from ? from : entry.startedAt
  const parts: { day: string; seconds: number }[] = []
  while (cursor < stop) {
    const day = toLocalDate(cursor, zone)
    const nextMidnight = parseUtc(startOfDayUtc(addCivilDays(day, 1), zone))
    const segmentEnd = nextMidnight < stop ? nextMidnight : stop
    parts.push({ day, seconds: secondsBetween(cursor, segmentEnd) })
    cursor = segmentEnd
  }
  return parts
}

const countsTowardTotals = (entry: TimeEntryRow) =>
  entry.source === "manual" || entry.recording !== "discarded"

const entryOut = (directory: Directory, titleOf: ReadonlyMap<string, { title: string; areaId: string; number: number }>, entry: TimeEntryRow, at: UtcDatetime) => {
  const activity = titleOf.get(entry.activityId)
  return {
    id: entry.id,
    activity: activity ? `${keyOfActivity(directory, activity)} ${activity.title}` : undefined,
    activityId: activity ? undefined : entry.activityId,
    source: entry.source,
    recording: entry.recording,
    startedAt: entry.startedAt,
    endedAt: effectiveEndOf(entry),
    running: entry.endedAt === null || undefined,
    minutes: Math.round(entrySeconds(entry, at) / 6) / 10,
  }
}

type RangeFilter = { from: UtcDatetime; to: UtcDatetime; area?: string; goal?: string; type?: string }

const entriesInRange = async (ctx: McpServerContext, filter: RangeFilter) => {
  const { repos } = ctx.useCaseContext
  const allowed = allowedAreaSet(ctx.scope)
  const [entries, activities] = await Promise.all([repos.timeEntries.listAll(), repos.activities.list()])
  const areaId = filter.area ? (await resolveArea(ctx, filter.area)).id : null
  const goalId = filter.goal ? (await resolveGoal(ctx, filter.goal)).id : null
  const typeId = filter.type ? (await resolveActivityType(ctx, filter.type)).id : null
  const byId = new Map(activities.map((row) => [row.id, row]))
  const at = parseUtc(now())
  const kept = entries.filter((entry) => {
    const activity = byId.get(entry.activityId)
    if (!activity) return false
    if (allowed !== null && !allowed.has(activity.areaId)) return false
    if (areaId !== null && activity.areaId !== areaId) return false
    if (goalId !== null && activity.goalId !== goalId) return false
    if (typeId !== null && activity.typeId !== typeId) return false
    const end = effectiveEndOf(entry) ?? at
    return entry.startedAt < filter.to && end > filter.from
  })
  return { entries: kept, byId, at }
}

export const registerTimerTools = (register: ToolRegistrar) => {
  register({
    name: "get_routine_state",
    title: "Get routine state",
    description:
      "Without activity: the running or paused timer, its current and upcoming steps. With activity: its routine's step tree with per-step timers and phase.",
    access: "read",
    domain: "timers",
    input: { activity: activityRef.optional() },
    run: async (args, ctx) => {
      if (args.activity === undefined) return activeTimerSummary(ctx)
      const activity = await resolveActivity(ctx, args.activity)
      return routineStateOf(ctx, activity.id)
    },
  })

  register({
    name: "control_timer",
    title: "Control timer",
    description:
      "Drive an activity's routine timer. play/playAll start or resume; playOnly, jumpTo and toggleDone need step. Starting stops any other timer. Returns the live snapshot.",
    access: "write",
    domain: "timers",
    input: {
      activity: activityRef,
      action: z.enum(TIMER_ACTIONS),
      step: activityRef.optional(),
      within: activityRef.optional().describe("Play only this part."),
      reopen: activityRef.optional().describe("A done activity to reopen."),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const activity = await resolveActivity(tctx, args.activity)
        await assertActivityTreeInScope(tctx, activity.id)
        const step = args.step ? await resolveActivity(tctx, args.step) : null
        const within = args.within ? await resolveActivity(tctx, args.within) : null
        const reopen = args.reopen ? await resolveActivity(tctx, args.reopen) : null
        const state = await getRoutineState(tctx.useCaseContext, { activityId: activity.id })
        if (state && !isWholeRoutineInScope(state.root, await viewOf(tctx, state.root))) {
          throw scopeForbidden(
            "Part of this routine is in an area outside this token's scope.",
            "Tell the user to run this routine's timer in the app."
          )
        }
        if (STARTS_TIMER.has(args.action) || reopen) await assertNoTimerOutsideScope(tctx)
        const session = await applyRoutineAction(tctx.useCaseContext, {
          activityId: activity.id,
          action: toAction(args.action, step?.id ?? null),
          within: within?.id ?? null,
          reopen: reopen?.id ?? null,
        })
        return sessionSnapshot(session, await viewOf(tctx, session.root))
      }),
  })

  register({
    name: "list_time_entries",
    title: "List time entries",
    description:
      "Time entries for an activity (and its sub-activities), or over from/to filtered by area, goal or type.",
    access: "read",
    domain: "timers",
    input: {
      activity: activityRef.optional(),
      includeSubActivities: z.boolean().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      area: areaRef.optional(),
      goal: goalRef.optional(),
      type: typeRef.optional(),
      limit: z.number().int().min(1).max(500).optional(),
      ...compactShape,
    },
    run: async (args, ctx) => {
      const directory = await loadDirectory(ctx, await loadSchemaLookups(ctx))
      const limit = args.limit ?? 100
      const listed = (entries: Record<string, unknown>[]) => (args.compact ? toTable(entries) : { entries })
      const at = parseUtc(now())
      if (args.activity) {
        const activity = await resolveActivity(ctx, args.activity)
        const ids = args.includeSubActivities === false ? [activity.id] : await idsInScopeUnder(ctx, activity.id)
        const [entries, rows] = await Promise.all([
          ctx.useCaseContext.repos.timeEntries.listForActivities(ids),
          ctx.useCaseContext.repos.activities.byIds(ids),
        ])
        const byId = new Map(rows.map((row) => [row.id, row]))
        const sorted = entries.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        return {
          ...listed(sorted.slice(0, limit).map((entry) => entryOut(directory, byId, entry, at))),
          total: sorted.length,
        }
      }
      const from = resolveUtcBound(ctx, args.from ?? "-P7D", "start")
      const to = resolveUtcBound(ctx, args.to ?? "now", "end")
      const found = await entriesInRange(ctx, { from, to, area: args.area, goal: args.goal, type: args.type })
      const sorted = found.entries.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      return {
        from,
        to,
        ...listed(sorted.slice(0, limit).map((entry) => entryOut(directory, found.byId, entry, found.at))),
        total: sorted.length,
      }
    },
  })

  register({
    name: "log_time",
    title: "Log time",
    description:
      "Record sessions done without the live timer: durationMinutes (ending now or at endedAt), or startedAt with endedAt or durationMinutes.",
    access: "write",
    domain: "timers",
    input: { sessions: z.array(SESSION_INPUT).min(1).max(50) },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const directory = await loadDirectory(tctx, await loadSchemaLookups(tctx))
        const sessions = []
        const rows = new Map<string, { title: string; areaId: string; number: number }>()
        for (const session of args.sessions) {
          const activity = await resolveActivity(tctx, session.activity)
          rows.set(activity.id, activity)
          sessions.push({ activityId: activity.id, ...toLoggedSpan(tctx, session) })
        }
        const logged = await logActivityTime(tctx.useCaseContext, { sessions })
        const at = parseUtc(now())
        return { logged: logged.map((entry) => entryOut(directory, rows, entry, at)) }
      }),
  })

  register({
    name: "summarize_time",
    title: "Summarize time",
    description:
      "Tracked minutes over from/to, grouped by area, goal, activity, type or day.",
    access: "read",
    domain: "timers",
    input: {
      from: z.string().optional().describe("Default -P7D."),
      to: z.string().optional().describe("Default now."),
      groupBy: z.enum(["area", "goal", "activity", "type", "day"]).optional(),
      area: areaRef.optional(),
      goal: goalRef.optional(),
      type: typeRef.optional(),
    },
    run: async (args, ctx) => {
      const lookups = await loadSchemaLookups(ctx)
      const directory = await loadDirectory(ctx, lookups)
      const from = resolveUtcBound(ctx, args.from ?? "-P7D", "start")
      const to = resolveUtcBound(ctx, args.to ?? "now", "end")
      const groupBy = args.groupBy ?? "area"
      const found = await entriesInRange(ctx, { from, to, area: args.area, goal: args.goal, type: args.type })
      const groups = new Map<string, { key: string; label: string; seconds: number; entries: number }>()
      const zone = timezoneOf(ctx)
      const add = (key: string, label: string, seconds: number) => {
        const group = groups.get(key) ?? { key, label, seconds: 0, entries: 0 }
        group.seconds += seconds
        group.entries += 1
        groups.set(key, group)
      }
      for (const entry of found.entries) {
        if (!countsTowardTotals(entry)) continue
        const activity = found.byId.get(entry.activityId)!
        if (groupBy === "day") {
          for (const part of splitByLocalDay(entry, found.at, from, to, zone)) add(part.day, part.day, part.seconds)
          continue
        }
        const [key, label] = ((): [string, string] => {
          switch (groupBy) {
            case "area":
              return [activity.areaId, directory.areas.get(activity.areaId)?.name ?? "?"]
            case "goal":
              return activity.goalId && directory.goals.get(activity.goalId)
                ? [activity.goalId, directory.goals.get(activity.goalId)!.title]
                : ["none", "No goal"]
            case "type":
              return activity.typeId
                ? [activity.typeId, lookups.types.find((type) => type.id === activity.typeId)?.name ?? "?"]
                : ["none", "No type"]
            case "activity":
              return [activity.id, `${keyOfActivity(directory, activity)} ${activity.title}`]
          }
        })()
        add(key, label, entrySeconds(entry, found.at, from, to))
      }
      const sorted = [...groups.values()].sort((a, b) =>
        groupBy === "day" ? a.key.localeCompare(b.key) : b.seconds - a.seconds
      )
      const minutes = (seconds: number) => Math.round(seconds / 6) / 10
      return {
        from,
        to,
        groupBy,
        totalMinutes: minutes(sorted.reduce((total, group) => total + group.seconds, 0)),
        groups: sorted.map((group) => ({
          id: group.key,
          label: group.label,
          minutes: minutes(group.seconds),
          entries: group.entries,
        })),
      }
    },
  })
}

import { now, parseUtc, secondsBetween, type UtcDatetime } from "@knight-os/core/datetime"
import { NotFoundError } from "@knight-os/core/errors"
import {
  act,
  closeRunning,
  endedInAttempt,
  endOverrun,
  entriesInRun,
  findNode,
  hasTimerActivity,
  leavesOf,
  leavesWithin,
  nextOpenAfter,
  recordTimed,
  runRowChanged,
  runningEntry,
  sessionOf,
  settleTime,
  tickLapped,
  timedInRun,
  toInstant,
  toSeconds,
  touchesRun,
  withCanceledInside,
  type Action,
  type Entry,
  type Outcome,
  type RoutineNode,
  type Run,
  type Session,
} from "../domain/routine"
import { isOpenStatus, type ActivityStatus } from "../domain/status"
import { byCreation } from "../domain/sub-activities"
import { resolveTimer } from "../domain/timer"
import type { Repos } from "../repositories"
import type { ActivityRecord } from "../schema/activities"
import { uuidV7 } from "../schema/helpers"
import type { RoutineRunRow } from "../schema/routine-runs"
import { effectiveEndOf, type StartedBy, type TimeEntryRow } from "../schema/time-entries"
import { descendantsOf, insertActivities, InvalidParentError, missingParent } from "./activity-rows"
import type { UseCaseContext } from "./context"

export class MissingRoutineError extends NotFoundError {}

export type RoutineAction = Action | { kind: "sync" }

// A stretch of timer time a Done just discarded, so the time can be offered back as typed in.
export type Discarded = { activityId: string; seconds: number; endedAt: UtcDatetime }

type Tx = { repos: Repos; workspaceId: string }

type RunRow = Omit<RoutineRunRow, "workspaceId">

type Loaded = {
  root: RoutineNode
  rows: Map<string, ActivityRecord>
  run: Run
  stored: Map<string, TimeEntryRow>
  hasRunRow: boolean
}

const NO_IDS: ReadonlySet<string> = new Set()

// Paused routines among this many of the latest runs stay in reach.
const RECENT_RUNS = 5

const RUN_PAGE = 20

const secondsOf = (instants: Record<string, UtcDatetime>) =>
  Object.fromEntries(Object.entries(instants).map(([id, at]) => [id, toSeconds(at)]))

const instantsOf = (seconds: Record<string, number>) =>
  Object.fromEntries(Object.entries(seconds).map(([id, at]) => [id, toInstant(at)]))

const nowSeconds = () => toSeconds(parseUtc(now()))

const later = (a: UtcDatetime, b: UtcDatetime) => (a > b ? a : b)

// `completedAt` is when it was really finished, which a late hand-over write knows better
// than the clock; reopening returns to the last open status.
const statusChange = (
  row: ActivityRecord,
  status: ActivityStatus,
  completedAt: UtcDatetime | null = null
) => {
  const timestamp = parseUtc(now())
  return {
    status,
    reopenStatus: isOpenStatus(row.status) ? row.status : row.reopenStatus,
    completedAt: status === "done" ? (completedAt ?? timestamp) : null,
    updatedAt: timestamp,
  }
}

// Ids handed out in order and replayable. The engine settles the hand-overs that fell due
// before it acts, with the same ids in the same order, so replaying that settle tells the
// entries a hand-over started from the one the action itself started.
const replayableIds = () => {
  const made: string[] = []
  let next = 0
  return {
    take: () => {
      if (next === made.length) made.push(uuidV7())
      const id = made[next]!
      next += 1
      return id
    },
    rewind: () => {
      next = 0
    },
  }
}

const actByUser = (
  loaded: Loaded,
  action: Action,
  seconds: number,
  within: string | null = null
) => {
  const ids = replayableIds()
  const known = new Set(loaded.run.entries.map((entry) => entry.id))
  const handedOver = new Set(
    sessionOf(loaded.root, loaded.run, seconds, ids.take).run.entries.map((entry) => entry.id)
  )
  ids.rewind()
  const outcome = act(loaded.root, loaded.run, action, seconds, ids.take, within)
  const byUser = new Set(
    outcome.run.entries.flatMap((entry) =>
      known.has(entry.id) || handedOver.has(entry.id) ? [] : [entry.id]
    )
  )
  return { outcome, byUser }
}

// What the dock follows on every page: a routine running, paused partway with a place to
// resume from, or whose part played on its own finished while the rest hasn't. One played to
// the end isn't, even after a step of it is reopened.
const inProgress = (session: Session) =>
  session.phase === "running" ||
  (session.phase === "paused" && session.run.cursor !== null && hasTimerActivity(session.run)) ||
  (session.phase === "scopeDone" && hasTimerActivity(session.run))

const subtreeIds = (rows: Map<string, ActivityRecord>, id: string) => {
  const ids = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows.values()) {
      if (row.parentId !== null && ids.has(row.parentId) && !ids.has(row.id)) {
        ids.add(row.id)
        grew = true
      }
    }
  }
  return ids
}

const pick = <T>(record: Record<string, T>, keep: (id: string) => boolean) =>
  Object.fromEntries(Object.entries(record).filter(([id]) => keep(id)))

// A row that only records when activities joined: the timer never played this run. With no
// cursor it can't be in progress either, so it's skipped without taking a recent run's place.
const isJoinOnly = (run: RunRow) =>
  run.cursor === null &&
  run.passed.length === 0 &&
  run.replay.length === 0 &&
  run.scopeId === null &&
  run.runStart === null &&
  Object.keys(run.attemptFrom).length === 0

// Play leaves a cursor, a part played on its own or a Start over on the run, and a run played
// to the end still has its timed time. What a moved part carries in (what it got past, its
// attempts, time from before it joined) and ticks never make a routine played.
const wasPlayed = (stored: RunRow, run: Run) =>
  stored.cursor !== null ||
  stored.scopeId !== null ||
  stored.runStart !== null ||
  timedInRun(run).length > 0

const withoutIds = <Row extends RunRow>(run: Row, ids: Set<string>, at: UtcDatetime): Row => ({
  ...run,
  cursor: run.cursor !== null && ids.has(run.cursor) ? null : run.cursor,
  scopeId: run.scopeId !== null && ids.has(run.scopeId) ? null : run.scopeId,
  passed: run.passed.filter((id) => !ids.has(id)),
  replay: run.replay.filter((id) => !ids.has(id)),
  attemptFrom: pick(run.attemptFrom, (id) => !ids.has(id)),
  joinedAt: pick(run.joinedAt, (id) => !ids.has(id)),
  updatedAt: at,
})

const emptyRun = (id: string, at: UtcDatetime): RunRow => ({
  id,
  cursor: null,
  passed: [],
  replay: [],
  scopeId: null,
  runStart: null,
  attemptFrom: {},
  joinedAt: {},
  updatedAt: at,
})

const latestOf = (instants: (UtcDatetime | null | undefined)[]) =>
  instants.reduce<UtcDatetime | null>(
    (latest, at) => (at && (latest === null || at > latest) ? at : latest),
    null
  )

const onlyIds = <Row extends RunRow>(run: Row, ids: Set<string>, at: UtcDatetime): Row => ({
  ...run,
  cursor: run.cursor !== null && ids.has(run.cursor) ? run.cursor : null,
  scopeId: null,
  passed: run.passed.filter((id) => ids.has(id)),
  replay: run.replay.filter((id) => ids.has(id)),
  attemptFrom: pick(run.attemptFrom, (id) => ids.has(id)),
  joinedAt: pick(run.joinedAt, (id) => ids.has(id)),
  updatedAt: at,
})

// What the routine an activity moves into learns about it. Its earlier time never counts
// there, but what it moved past and its attempts come along, whether or not that routine
// ran. Only a routine that ran takes its place too: one that never did starts from the top.
const joinedRun = (
  joined: RunRow | null,
  carried: RunRow | null,
  id: string,
  ids: Set<string>,
  at: UtcDatetime
): RunRow => {
  const joinedAt = Object.fromEntries([...ids].map((each) => [each, at]))
  const target = joined ?? emptyRun(id, at)
  if (!carried) {
    return { ...target, joinedAt: { ...target.joinedAt, ...joinedAt }, updatedAt: at }
  }
  return {
    ...target,
    cursor: isJoinOnly(target) ? target.cursor : (target.cursor ?? carried.cursor),
    passed: [...new Set([...target.passed, ...carried.passed])],
    replay: [...new Set([...target.replay, ...carried.replay])],
    attemptFrom: { ...target.attemptFrom, ...carried.attemptFrom },
    joinedAt: { ...target.joinedAt, ...joinedAt },
    updatedAt: at,
  }
}

// A part that was away from its routine comes back with how far it got there. A Start over
// it had there still holds, as a floor on its activities.
const rejoinedRun = (into: RunRow, part: RunRow, ids: Set<string>, at: UtcDatetime): RunRow => {
  const kept = withoutIds(into, ids, at)
  const floors = Object.fromEntries(
    [...ids].flatMap((id) => {
      const floor = latestOf([part.runStart, part.joinedAt[id]])
      return floor === null ? [] : [[id, floor]]
    })
  )
  return {
    ...kept,
    cursor: part.cursor ?? kept.cursor,
    passed: [...kept.passed, ...part.passed],
    replay: [...kept.replay, ...part.replay],
    attemptFrom: { ...kept.attemptFrom, ...part.attemptFrom },
    joinedAt: { ...kept.joinedAt, ...floors },
  }
}

// Whether an activity sat inside a group that's closed (done, or canceled after).
const underFinished = (rows: Map<string, ActivityRecord>, parentId: string | null): boolean => {
  const parent = parentId === null ? undefined : rows.get(parentId)
  if (!parent) return false
  return !isOpenStatus(parent.status) || underFinished(rows, parent.parentId)
}

// Played this run: the timer ran, or a play left a place to resume from.
const hasPlayed = (run: Run) => hasTimerActivity(run) || (run.started && run.cursor !== null)

// The activity as open as far as the engine knows, for an action that closes it itself.
const reopenedFor = (loaded: Loaded, id: string): Loaded => ({
  ...loaded,
  run: {
    ...loaded.run,
    done: loaded.run.done.filter((each) => each !== id),
    canceled: loaded.run.canceled.filter((each) => each !== id),
  },
})

const toEntry = (entry: TimeEntryRow): Entry => {
  const timed = { id: entry.id, activityId: entry.activityId, start: toSeconds(entry.startedAt) }
  const end = effectiveEndOf(entry)
  if (entry.source === "timer") {
    return {
      ...timed,
      manual: false,
      end: end === null ? null : toSeconds(end),
      recording: entry.recording,
    }
  }
  return {
    ...timed,
    manual: true,
    end: toSeconds(end ?? entry.endedAt),
    logged: toSeconds(entry.loggedAt),
  }
}

const rootOf = async ({ repos }: Tx, activityId: string) => {
  let row = await repos.activities.byId(activityId)
  const seen = new Set<string>()
  while (row?.parentId && !seen.has(row.parentId)) {
    seen.add(row.id)
    const parent = await repos.activities.byId(row.parentId)
    if (!parent) break
    row = parent
  }
  return row
}

const load = async ({ repos }: Tx, rootId: string): Promise<Loaded | null> => {
  const top = await repos.activities.byId(rootId)
  if (!top) return null
  const rows = new Map([[top.id, top]])
  let frontier = [top.id]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const parentId of frontier) {
      for (const child of await repos.activities.children(parentId)) {
        if (rows.has(child.id)) continue
        rows.set(child.id, child)
        next.push(child.id)
      }
    }
    frontier = next
  }
  const types = new Map((await repos.activityTypes.list()).map((type) => [type.id, type]))
  const childrenOf = (id: string) =>
    [...rows.values()].filter((row) => row.parentId === id && row.id !== rootId).sort(byCreation)
  const build = (row: ActivityRecord): RoutineNode => {
    const children = childrenOf(row.id).map(build)
    const typeTimer = row.typeId ? (types.get(row.typeId)?.timer ?? null) : null
    return {
      id: row.id,
      title: row.title,
      timer:
        children.length > 0
          ? { mode: "up", sound: row.timer?.sound ?? typeTimer?.sound ?? "none" }
          : resolveTimer(row.timer, typeTimer),
      typeId: row.typeId,
      generated: row.generated,
      series: row.series,
      children,
    }
  }
  const entries = await repos.timeEntries.listForActivities([...rows.keys()])
  const stored = await repos.routineRuns.byId(rootId)
  const run: Run = {
    entries: entries.map(toEntry).sort((a, b) => a.start - b.start),
    cursor: stored?.cursor ?? null,
    passed: stored?.passed ?? [],
    done: [...rows.values()].filter((row) => row.status === "done").map((row) => row.id),
    canceled: [...rows.values()].filter((row) => row.status === "canceled").map((row) => row.id),
    replay: stored?.replay ?? [],
    scopeId: stored?.scopeId ?? null,
    runStart: stored?.runStart ? toSeconds(stored.runStart) : 0,
    attemptFrom: secondsOf(stored?.attemptFrom ?? {}),
    joinedAt: secondsOf(stored?.joinedAt ?? {}),
    started: false,
  }
  const root = build(top)
  return {
    root,
    rows,
    stored: new Map(entries.map((entry) => [entry.id, entry])),
    hasRunRow: stored !== null,
    run: withCanceledInside(root, {
      ...run,
      started: stored !== null && wasPlayed(stored, run),
    }),
  }
}

const runningEntries = ({ repos }: Tx) => repos.timeEntries.listOpenIncludingDeleted()

const stateOf = async (tx: Tx, activityId: string) => {
  const root = await rootOf(tx, activityId)
  if (!root) return null
  const loaded = await load(tx, root.id)
  return loaded ? { root: loaded.root, run: loaded.run } : null
}

// Rolled forward past countdowns that ran out; nothing is written until the next action.
const sessionAt = async (tx: Tx, activityId: string, within: string | null = null) => {
  const state = await stateOf(tx, activityId)
  if (!state) return null
  return sessionOf(state.root, state.run, nowSeconds(), uuidV7, within)
}

const settled = (loaded: Loaded, seconds: number): Outcome => {
  const run = sessionOf(loaded.root, loaded.run, seconds, uuidV7).run
  return {
    run: { ...run, started: loaded.run.started || touchesRun(loaded.run, run) },
    laps: [],
  }
}

// An entry the engine starts is the user's when their action started it; every other one
// is a hand-over the routine made on its own.
const writeEntries = async (
  { repos, workspaceId }: Tx,
  stored: Map<string, TimeEntryRow>,
  entries: Entry[],
  byUser: ReadonlySet<string>
) => {
  for (const entry of entries) {
    if (entry.manual) continue
    const before = stored.get(entry.id)
    const startedAt = toInstant(entry.start)
    const endedAt = entry.end === null ? null : toInstant(Math.max(entry.start, entry.end))
    if (!before) {
      const startedBy: StartedBy = byUser.has(entry.id) ? "user" : "handover"
      await repos.timeEntries.insert({
        id: entry.id,
        workspaceId,
        activityId: entry.activityId,
        startedAt,
        endedAt,
        reconciledEnd: null,
        source: "timer",
        recording: entry.recording,
        loggedAt: null,
        startedBy,
        by: null,
      })
      continue
    }
    const beforeEnd = effectiveEndOf(before)
    const recording = before.source === "timer" && before.recording !== entry.recording
    const changed =
      recording ||
      before.activityId !== entry.activityId ||
      (beforeEnd === null) !== (endedAt === null) ||
      (beforeEnd !== null &&
        endedAt !== null &&
        Math.abs(secondsBetween(beforeEnd, endedAt)) >= 0.001)
    if (changed) {
      await repos.timeEntries.update(entry.id, {
        activityId: entry.activityId,
        endedAt,
        ...(before.source === "timer" ? { recording: entry.recording } : {}),
      })
    }
  }
}

// A step the routine moved past was done when its time in this attempt ended, not when
// this was written.
const passedAt = (run: Run, id: string) => {
  if (!run.passed.includes(id)) return null
  const end = endedInAttempt(run, id)
  return end === null ? null : toInstant(end)
}

// Only a row's own status decides what's written, so a canceled one is never ticked done
// or reopened by the routine passing it, playing it again, or starting over.
const writeTicks = async ({ repos }: Tx, before: string[], run: Run) => {
  const after = run.done
  for (const id of after.filter((each) => !before.includes(each))) {
    const row = await repos.activities.byId(id)
    if (!row || row.status === "done") continue
    await repos.activities.update(id, statusChange(row, "done", passedAt(run, id)))
  }
  for (const id of before.filter((each) => !after.includes(each))) {
    const row = await repos.activities.byId(id)
    if (row?.status !== "done") continue
    await repos.activities.update(id, statusChange(row, row.reopenStatus))
  }
}

// Ticking boxes on a routine the timer never played leaves it without a run; one it has
// keeps up with them.
const writeRun = async ({ repos }: Tx, rootId: string, loaded: Loaded, run: Run, at: UtcDatetime) => {
  if (!run.started && !loaded.hasRunRow) return
  if (loaded.hasRunRow && !runRowChanged(loaded.run, run)) return
  await repos.routineRuns.upsert({
    id: rootId,
    cursor: run.cursor,
    passed: run.passed,
    replay: run.replay,
    scopeId: run.scopeId,
    runStart: run.runStart > 0 ? toInstant(run.runStart) : null,
    attemptFrom: instantsOf(run.attemptFrom),
    joinedAt: instantsOf(run.joinedAt),
    updatedAt: at,
  })
}

const commit = async (
  tx: Tx,
  top: ActivityRecord,
  loaded: Loaded,
  outcome: Outcome,
  at: UtcDatetime,
  byUser: ReadonlySet<string> = NO_IDS
) => {
  if (outcome.laps.length > 0) {
    await insertActivities(
      tx.repos,
      tx.workspaceId,
      outcome.laps.map((lap) => {
        const parent = loaded.rows.get(lap.parentId)
        return {
          id: lap.id,
          areaId: parent?.areaId ?? top.areaId,
          parentId: lap.parentId,
          typeId: lap.typeId,
          title: lap.title,
          status: "todo" as const,
          origin: null,
          timer: { mode: "up" as const, sound: parent?.timer?.sound ?? "none" },
          generated: "lap" as const,
        }
      })
    )
  }
  await writeEntries(tx, loaded.stored, outcome.run.entries, byUser)
  await writeTicks(tx, loaded.run.done, outcome.run)
  await writeRun(tx, top.id, loaded, outcome.run, at)
}

const pause = async (tx: Tx, root: ActivityRecord, at: UtcDatetime) => {
  const loaded = await load(tx, root.id)
  if (!loaded) return
  const outcome = act(loaded.root, loaded.run, { kind: "pause" }, toSeconds(at), uuidV7)
  await commit(tx, root, loaded, outcome, at)
}

// One timer runs at a time. Another routine is paused through its own run, so its
// countdowns stop where they ran out and earlier attempts and Start over are respected.
const stopOthers = async (tx: Tx, loaded: Loaded, at: UtcDatetime) => {
  const running = (await runningEntries(tx)).filter((entry) => !loaded.rows.has(entry.activityId))
  const roots = new Map<string, ActivityRecord>()
  for (const entry of running) {
    const root = await rootOf(tx, entry.activityId)
    if (root) {
      roots.set(root.id, root)
      continue
    }
    await tx.repos.timeEntries.update(entry.id, { endedAt: later(entry.startedAt, at) })
  }
  for (const root of roots.values()) await pause(tx, root, at)
}

const stopInside = async (
  tx: Tx,
  top: ActivityRecord,
  loaded: Loaded,
  groupId: string,
  at: UtcDatetime
) => {
  const seconds = toSeconds(at)
  const group = subtreeIds(loaded.rows, groupId)
  // A part played on its own inside the group keeps its narrower scope; catching up with the
  // whole group would hand over to activities that never played.
  const stored = loaded.run.scopeId
  const scopeId = stored !== null && group.has(stored) ? stored : groupId
  // Still before the group, the timer first plays up to where it enters it, as it would have.
  const open = runningEntry(loaded.run)
  const known = new Set(loaded.run.entries.map((entry) => entry.id))
  const entered =
    open && group.has(open.activityId)
      ? null
      : settled(loaded, seconds).run.entries.find(
          (entry) => !entry.manual && !known.has(entry.id) && group.has(entry.activityId)
        )
  const start: Loaded = entered ? { ...loaded, run: settled(loaded, entered.start).run } : loaded
  const inside = settled({ ...start, run: { ...start.run, scopeId } }, seconds)
  const run = { ...closeRunning(inside.run, seconds), scopeId: loaded.run.scopeId }
  await commit(tx, top, loaded, { run, laps: [] }, at)
}

const catchUp = async (tx: Tx, activityId: string, at: UtcDatetime = parseUtc(now())) => {
  const top = await rootOf(tx, activityId)
  const loaded = top ? await load(tx, top.id) : null
  if (!top || !loaded) return
  await commit(tx, top, loaded, settled(loaded, toSeconds(at)), at)
}

const catchUpRunning = async (tx: Tx) => {
  for (const entry of await runningEntries(tx)) await catchUp(tx, entry.activityId)
}

const waitOn = async (tx: Tx, rootId: string, parentId: string, at: UtcDatetime) => {
  const loaded = await load(tx, rootId)
  const stored = await tx.repos.routineRuns.byId(rootId)
  if (!loaded || !stored) return
  const inside = findNode(loaded.root, parentId) ? leavesWithin(loaded.root, parentId) : []
  const last = inside.at(-1)
  const target =
    nextOpenAfter(inside, loaded.run, null) ??
    (last ? nextOpenAfter(leavesOf(loaded.root), loaded.run, last.node.id) : null)
  await tx.repos.routineRuns.upsert({ ...stored, cursor: target?.node.id ?? null, updatedAt: at })
}

const keepRunUp = async (
  tx: Tx,
  rows: Map<string, ActivityRecord>,
  rootId: string,
  was: ActivityStatus,
  id: string,
  status: ActivityStatus,
  at: UtcDatetime
) => {
  const stored = await tx.repos.routineRuns.byId(rootId)
  if (!stored) return
  const reopened = !isOpenStatus(was) && isOpenStatus(status)
  // Reopening a group frees everything finishing it moved past.
  const freed = subtreeIds(rows, id)
  const passed = reopened ? stored.passed.filter((each) => !freed.has(each)) : stored.passed
  const replay = isOpenStatus(status) ? stored.replay : stored.replay.filter((each) => each !== id)
  if (passed.length === stored.passed.length && replay.length === stored.replay.length) return
  await tx.repos.routineRuns.upsert({ ...stored, passed, replay, updatedAt: at })
}

const handOverFrom = async (tx: Tx, top: ActivityRecord, playing: string, at: UtcDatetime) => {
  const loaded = await load(tx, top.id)
  if (!loaded) return
  const { outcome, byUser } = actByUser(loaded, { kind: "next", from: playing }, toSeconds(at))
  await commit(tx, top, loaded, outcome, at, byUser)
}

const tickLappedStep = async (tx: Tx, rootId: string, id: string) => {
  const loaded = await load(tx, rootId)
  if (!loaded) return
  const ticked = tickLapped(loaded.run, loaded.root, id)
  if (ticked !== loaded.run) await writeTicks(tx, loaded.run.done, ticked)
}

const changeStatus = async (
  tx: Tx,
  id: string,
  status: ActivityStatus,
  completedAt: UtcDatetime | null,
  at: UtcDatetime
) => {
  const row = await tx.repos.activities.byId(id)
  const top = row ? await rootOf(tx, id) : null
  const loaded = top ? await load(tx, top.id) : null
  if (!row || !top || !loaded) return
  const seconds = toSeconds(at)
  const live = runningEntry(settled(loaded, seconds).run)
  // Whatever it was before, ticking the activity the timer is playing hands over. A
  // cancel is written first and handed over below, so the engine never counts it done
  // (a lapped step whose laps all end up canceled would be ticked).
  if (status === "done" && live?.activityId === id) {
    const ready = reopenedFor(loaded, id)
    const { outcome, byUser } = actByUser(ready, { kind: "toggleDone", id }, seconds)
    await commit(tx, top, loaded, outcome, at, byUser)
    const ticked = await tx.repos.activities.byId(id)
    const redate = completedAt !== null && row.status !== status
    if (ticked && (ticked.status !== status || redate)) {
      await tx.repos.activities.update(id, statusChange(ticked, status, completedAt))
    }
    return
  }
  if (row.status !== status) {
    await tx.repos.activities.update(id, statusChange(row, status, completedAt))
  }
  if (status === "canceled" && live && subtreeIds(loaded.rows, id).has(live.activityId)) {
    await handOverFrom(tx, top, live.activityId, at)
  }
  await keepRunUp(tx, loaded.rows, top.id, row.status, id, status, at)
  // A replayed lap only counts as behind once it's out of the replays.
  if (!isOpenStatus(status)) await tickLappedStep(tx, top.id, id)
}

// A lap the timer was still on when its activity was finished from the timer is done too,
// when its time ended, so no timed lap is left open under a finished activity.
const finishTimedLaps = async (
  { repos }: Tx,
  rows: Map<string, ActivityRecord>,
  timed: readonly Discarded[]
) => {
  const finished = new Set<string>()
  for (const row of rows.values()) {
    if (row.generated !== "lap" || !isOpenStatus(row.status)) continue
    const ends = timed.flatMap((stretch) => (stretch.activityId === row.id ? [stretch.endedAt] : []))
    const endedAt = latestOf(ends)
    if (endedAt === null) continue
    await repos.activities.update(row.id, statusChange(row, "done", endedAt))
    finished.add(row.id)
  }
  return finished
}

// The waiting time under what was finished is recorded or discarded, never deleted: the
// clock still reads what ran. Once played, what's still open inside it is moved past, so
// the timer doesn't linger on something finished; a play or a reopen brings it back.
const settleCompletion = async (
  tx: Tx,
  rootId: string,
  subtree: Set<string>,
  played: boolean,
  wasAt: string | null,
  at: UtcDatetime,
  recordTime: boolean
): Promise<Discarded[]> => {
  const loaded = await load(tx, rootId)
  if (!loaded) return []
  const before = withCanceledInside(loaded.root, loaded.run)
  // Only this run's time is offered back: what a step held before it joined the routine,
  // or from before a Start over, was never part of it.
  const counted = entriesInRun(before).filter(
    (entry) =>
      !entry.manual &&
      entry.recording === "pending" &&
      entry.end !== null &&
      subtree.has(entry.activityId) &&
      !before.canceled.includes(entry.activityId) &&
      entry.end > entry.start
  )
  const discarded = counted.map((entry) => ({
    activityId: entry.activityId,
    seconds: (entry.end ?? entry.start) - entry.start,
    endedAt: toInstant(entry.end ?? entry.start),
  }))
  // Done from the timer records exactly what Add time would have been offered.
  const run = recordTime
    ? recordTimed(before, subtree, new Set(counted.map((entry) => entry.id)))
    : settleTime(before, subtree)
  const offered = recordTime ? [] : discarded
  await writeEntries(tx, loaded.stored, run.entries, NO_IDS)
  const lapsDone = recordTime ? await finishTimedLaps(tx, loaded.rows, discarded) : NO_IDS
  const stored = await tx.repos.routineRuns.byId(rootId)
  if (!stored) return offered
  const parents = new Set([...loaded.rows.values()].flatMap((row) => row.parentId ?? []))
  const stillOpen = played
    ? [...subtree].filter((each) => {
        const row = loaded.rows.get(each)
        return (
          row !== undefined &&
          !parents.has(each) &&
          !lapsDone.has(each) &&
          isOpenStatus(row.status) &&
          !stored.passed.includes(each)
        )
      })
    : []
  const replay = stored.replay.filter((each) => !subtree.has(each))
  const passed = [...stored.passed, ...stillOpen]
  // Resume moves on to what's still open after the finished part, within what's being
  // played, as it would after Next; only with nothing after it does it go back to an earlier
  // one. The engine's own rule decides what's open (canceled groups, replays, passed).
  const next: Run = { ...run, passed, replay }
  const scoped = leavesWithin(loaded.root, stored.scopeId)
  const lastInside = scoped.findLast((leaf) => subtree.has(leaf.node.id))
  const resumeAt =
    nextOpenAfter(scoped, next, lastInside?.node.id ?? null) ?? nextOpenAfter(scoped, next, null)
  // A cursor inside what was finished moves on, as does one this Done dropped from it.
  const cursor =
    subtree.has(stored.cursor ?? "") || (stored.cursor === null && played && subtree.has(wasAt ?? ""))
      ? (resumeAt?.node.id ?? null)
      : stored.cursor
  if (stillOpen.length === 0 && replay.length === stored.replay.length && cursor === stored.cursor) {
    return offered
  }
  await tx.repos.routineRuns.upsert({ ...stored, passed, replay, cursor, updatedAt: at })
  return offered
}

// Done or Canceled on the activity the timer is playing moves the routine on, as ticking
// it in the timer does. Reopening one the routine moved past puts it back in the run.
// Hand-overs that fell due are written first, so the change lands on the routine as it is
// now: a step that already ran out was ticked when it ended, before this changes it.
// Only a change of status dates it, so marking a done activity done again keeps its date.
// Every user's Done lands here (the timer, the status menu, a sub-activity's box), so the
// timer's waiting time is settled in one place; the timer's own hand-overs never come here.
export const setStatusInTx = async (
  repos: Repos,
  workspaceId: string,
  id: string,
  status: ActivityStatus,
  completedAt: UtcDatetime | null = null,
  recordTime = false
): Promise<Discarded[]> => {
  const tx: Tx = { repos, workspaceId }
  const first = await repos.activities.byId(id)
  const root = first ? await rootOf(tx, id) : null
  if (!first || !root) return []
  // A Done that changes nothing (a stale tab, a second click) leaves the run alone.
  if (status === "done" && first.status === "done") return []
  // One instant for the whole change, so nothing rolls forward between catching up and
  // acting: a countdown running out right now is either closed or still the one playing.
  const at = parseUtc(now())
  const seconds = toSeconds(at)
  const settles = status === "done"
  // Finishing a group while one of its activities plays catches the timer up only inside
  // the group, then stops it: hand-overs within it keep their time, and the activity after
  // the group never starts.
  const before = await load(tx, root.id)
  if (settles && before) {
    const group = subtreeIds(before.rows, id)
    const inGroup = (entry: { activityId: string } | null) =>
      entry !== null && entry.activityId !== id && group.has(entry.activityId)
    // Playing inside it now, or about to be once a hand-over that fell due is written.
    if (inGroup(runningEntry(before.run)) || inGroup(runningEntry(settled(before, seconds).run))) {
      await stopInside(tx, root, before, id, at)
    }
  }
  await catchUp(tx, id, at)
  const row = await repos.activities.byId(id)
  const top = row ? await rootOf(tx, id) : null
  const loaded = top ? await load(tx, top.id) : null
  if (!row || !top || !loaded) return []
  // A step that ticked itself while catching up keeps its time waiting for its own choice.
  if (status === "done" && row.status === "done") return []
  const settledRun = settled(loaded, seconds).run
  const subtree = subtreeIds(loaded.rows, id)
  await changeStatus(tx, id, status, completedAt, at)
  if (!settles) return []
  return settleCompletion(
    tx,
    top.id,
    subtree,
    hasPlayed(settledRun),
    before?.run.cursor ?? null,
    at,
    recordTime && status === "done"
  )
}

// A parent's time is the sum of its sub-activities', so a countdown it held as a single
// activity becomes a stopwatch with the same sound once it has any.
const countUpParents = async (repos: Repos, parentIds: readonly string[], at: UtcDatetime) => {
  for (const parentId of new Set(parentIds)) {
    const row = await repos.activities.byId(parentId)
    if (row?.timer?.mode !== "down") continue
    if ((await repos.activities.children(parentId)).length === 0) continue
    await repos.activities.update(parentId, {
      timer: { mode: "up", sound: row.timer.sound },
      updatedAt: at,
    })
  }
}

// Hand-overs that fell due are written first, so nothing added is timed from before it
// existed. An activity that gains its first sub-activities is timed through them from then
// on: a countdown on it that ran out first hands over as the timer would have; one still
// going stops now, and the routine waits on the first new open activity under it.
export const adoptInTx = async <T>(
  repos: Repos,
  workspaceId: string,
  parentIds: readonly string[],
  change: () => Promise<T>
): Promise<T> => {
  const tx: Tx = { repos, workspaceId }
  const at = parseUtc(now())
  const seconds = toSeconds(at)
  const waiting: { rootId: string; parentId: string }[] = []
  for (const parentId of new Set(parentIds)) {
    const top = await rootOf(tx, parentId)
    const loaded = top ? await load(tx, top.id) : null
    const node = loaded ? findNode(loaded.root, parentId) : null
    if (!top || !loaded || !node) continue
    const caughtUp = settled(loaded, seconds)
    const becomesParent = node.children.length === 0
    const playing = becomesParent && runningEntry(caughtUp.run)?.activityId === parentId
    const outcome = playing
      ? act(loaded.root, loaded.run, { kind: "pause" }, seconds, uuidV7)
      : caughtUp
    await commit(tx, top, loaded, outcome, at)
    const waits = playing || (loaded.hasRunRow && outcome.run.cursor === parentId)
    if (becomesParent && waits) waiting.push({ rootId: top.id, parentId })
  }
  const result = await change()
  for (const { rootId, parentId } of waiting) await waitOn(tx, rootId, parentId, at)
  await countUpParents(repos, parentIds, at)
  return result
}

// A timer edit lands on the routine as it is: hand-overs due under the old lengths are
// written first, and a countdown the edit leaves at or past its new length ends at the
// edit, so the activities after it never get time from before it.
export const retimeInTx = async <T>(
  repos: Repos,
  workspaceId: string,
  change: () => Promise<T>
): Promise<T> => {
  const tx: Tx = { repos, workspaceId }
  await catchUpRunning(tx)
  const result = await change()
  const at = parseUtc(now())
  for (const entry of await runningEntries(tx)) {
    const top = await rootOf(tx, entry.activityId)
    const loaded = top ? await load(tx, top.id) : null
    if (!top || !loaded) continue
    const run = endOverrun(loaded.root, loaded.run, toSeconds(at), uuidV7)
    if (run === loaded.run) continue
    await commit(tx, top, loaded, { run, laps: [] }, at)
  }
  return result
}

// Hand-overs that fell due are written before the routine's tree or timers change, so the
// change never rewrites how far a countdown got.
export const catchUpInTx = (repos: Repos, workspaceId: string, id: string) =>
  catchUp({ repos, workspaceId }, id)

// A deleted part takes its share of its routine's run with it, kept under its own id while
// it's hidden, so the routine plays on without it and Undo can bring that share back. The
// top of a routine already owns its run.
export const splitOffInTx = async (repos: Repos, workspaceId: string, id: string) => {
  const tx: Tx = { repos, workspaceId }
  const top = await rootOf(tx, id)
  if (!top || top.id === id) return
  const stored = await repos.routineRuns.byId(top.id)
  const loaded = stored ? await load(tx, top.id) : null
  if (!stored || !loaded) return
  const at = parseUtc(now())
  const part = subtreeIds(loaded.rows, id)
  await repos.routineRuns.upsert({ ...onlyIds(stored, part, at), id })
  await repos.routineRuns.upsert(withoutIds(stored, part, at))
}

// A part back under a routine brings how far it got while it was away into that run.
export const rejoinInTx = async (repos: Repos, workspaceId: string, ids: readonly string[]) => {
  const tx: Tx = { repos, workspaceId }
  const at = parseUtc(now())
  for (const id of ids) {
    const part = await repos.routineRuns.byId(id)
    const top = await rootOf(tx, id)
    const loaded = top && part ? await load(tx, top.id) : null
    if (!part || !top || !loaded || top.id === id) continue
    const into = (await repos.routineRuns.byId(top.id)) ?? emptyRun(top.id, at)
    await repos.routineRuns.upsert(rejoinedRun(into, part, subtreeIds(loaded.rows, id), at))
    await repos.routineRuns.deleteById(id)
  }
}

// Finishing the group it left only moved past it, so moved somewhere new it plays there.
// What the timer itself moved past stays passed.
const freeMoved = async (tx: Tx, rootId: string, moved: Set<string>, at: UtcDatetime) => {
  const stored = await tx.repos.routineRuns.byId(rootId)
  if (!stored) return
  const passed = stored.passed.filter((each) => !moved.has(each))
  if (passed.length === stored.passed.length) return
  await tx.repos.routineRuns.upsert({ ...stored, passed, updatedAt: at })
}

// Left in place, a part played on its own that no longer holds what's playing would hand
// over back to the part's first activity; the whole routine plays on instead.
const widenPastPlaying = async (tx: Tx, rootId: string, at: UtcDatetime) => {
  const stored = await tx.repos.routineRuns.byId(rootId)
  const loaded = stored?.scopeId ? await load(tx, rootId) : null
  if (!stored || !loaded || stored.scopeId === null) return
  const playing = runningEntry(loaded.run)?.activityId ?? stored.cursor
  if (playing === null) return
  const inScope = leavesWithin(loaded.root, stored.scopeId).some((leaf) => leaf.node.id === playing)
  if (inScope) return
  await tx.repos.routineRuns.upsert({ ...stored, scopeId: null, updatedAt: at })
}

const requireParent = async (repos: Repos, id: string, parentId: string | null) => {
  if (parentId === null) return
  if (!(await repos.activities.byId(parentId))) throw missingParent()
  const below = await descendantsOf(repos, id)
  if (parentId === id || below.some((child) => child.id === parentId)) {
    throw new InvalidParentError("An activity can't be inside its own sub-activity.")
  }
}

// Moving an activity between routines: it's paused through the routine it leaves, and what
// it ran there never counts in the run of the one it joins. Made its own routine, it keeps
// its old run's floors, attempts and ticks, so time before a Start over still doesn't count.
// Returns false when there's no such activity.
export const moveInTx = async (
  repos: Repos,
  workspaceId: string,
  id: string,
  parentId: string | null
) => {
  const tx: Tx = { repos, workspaceId }
  const row = await repos.activities.byId(id)
  if (!row) return false
  if (row.parentId === parentId) return true
  await requireParent(repos, id, parentId)
  const from = await rootOf(tx, id)
  const to = parentId === null ? null : await rootOf(tx, parentId)
  if (!from) return false
  await catchUp(tx, from.id)
  if (to && to.id !== from.id) await catchUp(tx, to.id)
  const loaded = await load(tx, from.id)
  if (!loaded) return false
  const subtree = subtreeIds(loaded.rows, id)
  const at = parseUtc(now())
  const live = runningEntry(loaded.run)
  const leavesFinishedGroup = underFinished(loaded.rows, row.parentId)
  if (to?.id !== from.id && live && subtree.has(live.activityId)) await pause(tx, from, at)
  await adoptInTx(repos, workspaceId, parentId === null ? [] : [parentId], () =>
    repos.activities.update(id, { parentId, updatedAt: parseUtc(now()) })
  )
  if (to?.id === from.id) {
    if (leavesFinishedGroup && !underFinished(loaded.rows, parentId)) {
      await freeMoved(tx, from.id, subtree, at)
    }
    await widenPastPlaying(tx, from.id, at)
    return true
  }
  const left = await repos.routineRuns.byId(from.id)
  if (left && from.id === id) await repos.routineRuns.deleteById(from.id)
  if (left && from.id !== id) await repos.routineRuns.upsert(withoutIds(left, subtree, at))
  const carried = left ? onlyIds(left, subtree, at) : null
  if (parentId === null) {
    if (carried) await repos.routineRuns.upsert({ ...carried, id })
    if (leavesFinishedGroup) await freeMoved(tx, id, subtree, at)
    return true
  }
  if (!to) return true
  await repos.routineRuns.upsert(
    joinedRun(await repos.routineRuns.byId(to.id), carried, to.id, subtree, at)
  )
  const landed = await load(tx, to.id)
  if (leavesFinishedGroup && landed && !underFinished(landed.rows, parentId)) {
    await freeMoved(tx, to.id, subtree, at)
  }
  return true
}

// `reopen` is a done activity played again: it goes back to In progress once the replay has
// started, so the replay is finished the same way as any run, by setting its status. Played
// first, since reopening first would free what the routine had moved past and skip it.
const applyInTx = async (
  tx: Tx,
  activityId: string,
  action: RoutineAction,
  within: string | null,
  reopen: string | null
) => {
  const top = await rootOf(tx, activityId)
  const loaded = top ? await load(tx, top.id) : null
  if (!top || !loaded) throw new MissingRoutineError("That activity doesn't exist.")
  const at = parseUtc(now())
  const seconds = toSeconds(at)
  // A canceled activity never plays, yet ticking its box marks it done.
  const ready: Loaded =
    action.kind === "toggleDone" && loaded.rows.get(action.id)?.status === "canceled"
      ? reopenedFor(loaded, action.id)
      : loaded
  const { outcome, byUser } =
    action.kind === "sync"
      ? { outcome: settled(ready, seconds), byUser: NO_IDS }
      : actByUser(ready, action, seconds, within)

  if (runningEntry(outcome.run)) await stopOthers(tx, ready, at)
  await commit(tx, top, ready, outcome, at, byUser)
  if (reopen !== null && runningEntry(outcome.run) && loaded.rows.get(reopen)?.status === "done") {
    await setStatusInTx(tx.repos, tx.workspaceId, reopen, "progress")
    const reopened = await load(tx, top.id)
    if (reopened) return sessionOf(reopened.root, reopened.run, seconds, uuidV7, within)
  }
  return sessionOf(
    (await load(tx, top.id))?.root ?? loaded.root,
    outcome.run,
    seconds,
    uuidV7,
    within
  )
}

export const getRoutineState = (ctx: UseCaseContext, input: { activityId: string }) =>
  stateOf({ repos: ctx.repos, workspaceId: ctx.workspaceId }, input.activityId)

// The routine to keep in reach on every page: the one running, or else the last one paused
// partway. Ticks alone never put a routine here. A run row outlives its routine when its top
// activity is moved under another, so those rows, and rows that only record moves, aren't
// counted among the recent ones.
export const getActiveRoutine = async (ctx: UseCaseContext) => {
  const tx: Tx = { repos: ctx.repos, workspaceId: ctx.workspaceId }
  for (const entry of await runningEntries(tx)) {
    const session = await sessionAt(tx, entry.activityId)
    if (session?.phase === "running") return { root: session.root, run: session.run }
  }
  let looked = 0
  for (let offset = 0; looked < RECENT_RUNS; offset += RUN_PAGE) {
    const runs = await ctx.repos.routineRuns.listRecent(RUN_PAGE, offset)
    for (const run of runs) {
      if (looked >= RECENT_RUNS) break
      if (isJoinOnly(run)) continue
      if ((await rootOf(tx, run.id))?.id !== run.id) continue
      looked += 1
      const session = await sessionAt(tx, run.id)
      if (session && inProgress(session)) return { root: session.root, run: session.run }
    }
    if (runs.length < RUN_PAGE) break
  }
  return null
}

// A timer left running on an activity that's gone is closed here, so it can't hide the
// routine really playing behind it.
export const getPlayingRoutineId = (ctx: UseCaseContext) =>
  ctx.withTransaction(async (repos) => {
    const tx: Tx = { repos, workspaceId: ctx.workspaceId }
    const at = parseUtc(now())
    let playing: string | null = null
    for (const entry of await runningEntries(tx)) {
      const root = await rootOf(tx, entry.activityId)
      if (root) {
        playing ??= root.id
        continue
      }
      await repos.timeEntries.update(entry.id, { endedAt: later(entry.startedAt, at) })
    }
    return playing
  })

export const applyRoutineAction = (
  ctx: UseCaseContext,
  input: {
    activityId: string
    action: RoutineAction
    within?: string | null
    reopen?: string | null
  }
) =>
  ctx.withTransaction((repos) =>
    applyInTx(
      { repos, workspaceId: ctx.workspaceId },
      input.activityId,
      input.action,
      input.within ?? null,
      input.reopen ?? null
    )
  )

export const moveActivityWithRoutine = (
  ctx: UseCaseContext,
  input: { id: string; parentId: string | null }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await moveInTx(repos, ctx.workspaceId, input.id, input.parentId))) return null
    return repos.activities.byId(input.id)
  })

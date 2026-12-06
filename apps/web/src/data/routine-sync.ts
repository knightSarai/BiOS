import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  act,
  cuesAhead,
  nodesOf,
  runningEntry,
  sessionOf,
  uuidV7,
  withLaps,
  type Action,
  type Session,
} from "@knight-os/data/domain"
import {
  armedAsOfFor,
  armGenerationFor,
  armRoutine,
  disarmPending,
  disarmRoutine,
  hasArmed,
  isArmed,
} from "@/activities/timer-runner"
import { isTRPCClientError } from "@/lib/errors"
import { dataClient } from "@/trpc/data-client"
import { isNetworkError } from "./connection"
import { dataKeys } from "./keys"
import {
  hasPendingOverlap,
  invalidateAll,
  patch,
  type Patch,
} from "./optimistic"
import {
  calibrateServerClock,
  rawClientSeconds,
  serverNowSeconds,
} from "./server-clock"
import type { RoutineSession, RoutineState } from "./types"

type RoutineRequest = {
  activityId: string
  action: Action | { kind: "sync" }
  within?: string | null
  reopen?: string | null
}

// Every routine action can tick activities, add laps and move time.
const routineAffectedKeys = (workspace: string) => [
  dataKeys.activities(workspace),
  dataKeys.routines(workspace),
  dataKeys.areas(workspace),
  dataKeys.notebook(workspace),
]

const invalidateRoutineData = (queryClient: QueryClient, workspace: string) =>
  invalidateAll(queryClient, routineAffectedKeys(workspace))

// Stopping the timer by hand silences it at once; a routine that finishes by itself lets
// its last cue ring out.
const silences = (action: RoutineRequest["action"]) =>
  action.kind === "pause" ||
  action.kind === "startOver" ||
  action.kind === "jumpTo"

const isMissingRoutine = (error: unknown) =>
  isTRPCClientError(error) && error.data?.code === "NOT_FOUND"

// The state every cached view of this routine shows, keyed by any activity inside it.
const routineStatePatches = (
  workspace: string,
  routineId: string,
  next: NonNullable<RoutineState>
): Patch[] => [
  patch<RoutineState>(dataKeys.routineStates(workspace), (state) =>
    state && state.root.id === routineId ? next : state
  ),
  patch<RoutineState>(dataKeys.activeRoutine(workspace), (state) => {
    if (runningEntry(next.run)) return next
    return state && state.root.id === routineId ? next : state
  }),
]

const cachedRoutineState = (
  queryClient: QueryClient,
  workspace: string,
  activityId: string
): NonNullable<RoutineState> | null => {
  const direct = queryClient.getQueryData<RoutineState>(
    dataKeys.routineState(workspace, activityId)
  )
  if (direct) return direct
  const active = queryClient.getQueryData<RoutineState>(
    dataKeys.activeRoutine(workspace)
  )
  if (active && active.root.id === activityId) return active
  for (const [, state] of queryClient.getQueriesData<RoutineState>({
    queryKey: dataKeys.routineStates(workspace),
  })) {
    if (state && state.root.id === activityId) return state
  }
  return null
}

// The same engine the server runs, applied to what's cached, so a tap shows at once. Laps get
// ids of their own here; the server's answer replaces them.
const routineActionPatches = (
  queryClient: QueryClient,
  workspace: string,
  { activityId, action, within = null }: RoutineRequest
): Patch[] => {
  if (action.kind === "sync") return []
  const state = cachedRoutineState(queryClient, workspace, activityId)
  if (!state) return []
  const outcome = act(
    state.root,
    state.run,
    action,
    serverNowSeconds(),
    uuidV7,
    within
  )
  const next = { root: withLaps(state.root, outcome.laps), run: outcome.run }
  return routineStatePatches(workspace, state.root.id, next)
}

const settleRoutineSession = (
  queryClient: QueryClient,
  workspace: string,
  session: RoutineSession
) => {
  const next = { root: session.root, run: session.run }
  for (const change of routineStatePatches(workspace, session.root.id, next)) {
    change.apply(queryClient)
  }
}

// `asOf` is when the state was read, which for a read made here is when it went out.
const armFromSession = (
  queryClient: QueryClient,
  workspace: string,
  session: Session,
  silence: boolean,
  asOf = session.now
) =>
  armRoutine({
    workspaceId: workspace,
    asOf,
    running: session.phase === "running",
    silence,
    routineId: session.root.id,
    ids: nodesOf(session.root).map((node) => node.id),
    sound: session.root.timer.sound,
    cues: cuesAhead(session),
    clock: serverNowSeconds,
    onHandOver: () =>
      void syncRoutine(queryClient, workspace, session.root.id).catch(
        (error: unknown) => {
          if (isNetworkError(error)) return
          toast.error(
            `Couldn't move ${session.root.title || "the timer"} on. Reload to catch up.`
          )
        }
      ),
  })

// Armed from the committed result rather than from a component's callback, so a click that a
// hand-over sync overtakes, or a page that unmounts, still leaves the right schedule.
const applyRoutine = async (
  queryClient: QueryClient,
  workspace: string,
  { activityId, action, within = null, reopen = null }: RoutineRequest,
  resync?: number
) => {
  const sentAt = rawClientSeconds()
  const session = await dataClient.routines.act.mutate({
    workspace,
    activityId,
    action,
    within,
    reopen,
  })
  if (resync !== undefined && isSuperseded(workspace, resync)) return session
  calibrateServerClock(session.now, (sentAt + rawClientSeconds()) / 2)
  settleRoutineSession(queryClient, workspace, session)
  armFromSession(queryClient, workspace, session, silences(action))
  return session
}

// A routine deleted while a hand-over was waiting has nothing left to sync.
const syncRoutine = (
  queryClient: QueryClient,
  workspace: string,
  activityId: string,
  resync?: number
) =>
  applyRoutine(
    queryClient,
    workspace,
    {
      activityId,
      action: { kind: "sync" },
    },
    resync
  )
    .catch((error: unknown) => {
      if (!isMissingRoutine(error)) throw error
      if (resync === undefined || !isSuperseded(workspace, resync)) {
        disarmRoutine(workspace, activityId)
      }
      return null
    })
    .finally(() => {
      if (resync === undefined || !isSuperseded(workspace, resync)) {
        return invalidateRoutineData(queryClient, workspace)
      }
    })

const isCachedAsRunning = (queryClient: QueryClient, workspace: string) => {
  const active = queryClient.getQueryData<RoutineState>(
    dataKeys.activeRoutine(workspace)
  )
  return active ? Boolean(runningEntry(active.run)) : false
}

// A countdown that ran out while the page was away rolls on here, but not in the database.
const missedHandOver = (state: NonNullable<RoutineState>, session: Session) => {
  const live = runningEntry(state.run)
  return live !== null && runningEntry(session.run)?.id !== live.id
}

// Moves on every resync, so an older one still out when a newer one starts drops its answer
// instead of arming over it.
const resyncToken = new Map<string, number>()

type ResyncStart = { token: number; genBefore: number; asOfBefore: number }

const isSuperseded = (workspace: string, token: number) =>
  resyncToken.get(workspace) !== token

const armedSince = (
  queryClient: QueryClient,
  workspace: string,
  genBefore: number
) =>
  armGenerationFor(workspace) !== genBefore ||
  hasPendingOverlap(queryClient, [dataKeys.routines(workspace)])

// Reads the routine the armed timer belongs to, without writing, and arms it from what it reads:
// a skip, jump or Start over made on another device moves the cues and the hand-over here too.
// A tap here that landed, or is still showing, since the resync started wins over it, and the
// read arms as of the last arm's `asOf` from before the resync started, so a tap the server
// answers later still wins. A hand-over that came due while away is written instead, so the
// database records it.
const rearmFromRead = async (
  queryClient: QueryClient,
  workspace: string,
  activityId: string,
  { token, genBefore, asOfBefore }: ResyncStart
) => {
  const state = await dataClient.routines.state.query({ workspace, activityId })
  if (isSuperseded(workspace, token)) return
  if (armedSince(queryClient, workspace, genBefore)) {
    await invalidateAll(queryClient, [dataKeys.routines(workspace)])
    return
  }
  if (!state) {
    disarmPending(workspace)
    await invalidateRoutineData(queryClient, workspace)
    return
  }
  const nowSec = Math.max(serverNowSeconds(), asOfBefore)
  const session = sessionOf(state.root, state.run, nowSec, () => "unsaved")
  if (missedHandOver(state, session)) {
    await syncRoutine(queryClient, workspace, activityId, token)
    return
  }
  for (const change of routineStatePatches(workspace, state.root.id, state)) {
    change.apply(queryClient)
  }
  armFromSession(queryClient, workspace, session, false, asOfBefore)
  await invalidateAll(queryClient, [dataKeys.routines(workspace)])
}

// Writes the hand-overs the running routine missed and arms the ones ahead. `force` re-arms
// one already armed, after its timers or its tree changed; with nothing running, no
// hand-over stays scheduled, and a timer still shown running (paused on another device) is
// read again so it stops ticking. One already armed without `force` is only read again. A
// play or tap here while the server was being asked wins over its "nothing running".
const resyncRunningRoutine = async (
  queryClient: QueryClient,
  workspace: string,
  force: boolean
) => {
  const token = (resyncToken.get(workspace) ?? 0) + 1
  resyncToken.set(workspace, token)
  const genBefore = armGenerationFor(workspace)
  const asOfBefore = armedAsOfFor(workspace)
  const playing = await dataClient.routines.playingRoutineId.mutate({
    workspace,
  })
  if (isSuperseded(workspace, token)) return
  if (playing === null) {
    if (armedSince(queryClient, workspace, genBefore)) return
    const stale =
      hasArmed(workspace) || isCachedAsRunning(queryClient, workspace)
    disarmPending(workspace)
    if (stale) await invalidateRoutineData(queryClient, workspace)
    return
  }
  if (!force && isArmed(workspace, playing)) {
    await rearmFromRead(queryClient, workspace, playing, {
      token,
      genBefore,
      asOfBefore,
    })
    return
  }
  await syncRoutine(queryClient, workspace, playing, token)
}

// After a change to a routine's tree; offline, reconnecting catches it up instead.
const rearmQuietly = (queryClient: QueryClient, workspace: string) =>
  resyncRunningRoutine(queryClient, workspace, true).catch((error: unknown) => {
    if (isNetworkError(error)) return
    toast.error("Couldn't catch the timer up. Reload to try again.")
  })

export {
  applyRoutine,
  cachedRoutineState,
  invalidateRoutineData,
  rearmQuietly,
  resyncRunningRoutine,
  routineActionPatches,
  routineAffectedKeys,
  settleRoutineSession,
  syncRoutine,
}
export type { RoutineRequest }

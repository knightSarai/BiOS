import { eq } from "drizzle-orm"
import { vi } from "vitest"
import { addSeconds, now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { sessionOf, toSeconds, type Action } from "../domain/routine"
import type { ActivityStatus } from "../domain/status"
import type { TimerConfig } from "../domain/timer"
import { makeRepos } from "../repositories"
import { uuidV7 } from "../schema/helpers"
import { timeEntries, type NewTimeEntryRecord } from "../schema/time-entries"
import { setStatusInTx } from "../use-cases/routines"
import { openDataCaller, WORKSPACES } from "./data-caller"

// The web repositories' calls, made through the data router against a real local database,
// so the routine suites read as they did against Dexie.

type Caller = Awaited<ReturnType<typeof openDataCaller>>["caller"]
export type ActivityInput = Parameters<Caller["activities"]["createMany"]>[0]["activities"][number]
type HolderInput = Parameters<Caller["activities"]["addSeries"]>[0]["holder"]
type RepeatInput = Parameters<Caller["activities"]["addSeries"]>[0]["repeats"][number]
type LoggedInput = Parameters<Caller["timeEntries"]["log"]>[0]["sessions"][number]
type SpanInput = NonNullable<Parameters<Caller["activities"]["addSeries"]>[0]["logged"]>[number]
type RoutineAction = Action | { kind: "sync" }
type TypeColor = Parameters<Caller["activityTypes"]["create"]>[0]["color"]

export const mine = { workspace: WORKSPACES.mine }

export const later = (seconds: number) =>
  vi.setSystemTime(new Date(addSeconds(parseUtc(now()), seconds)))

export const down = (seconds: number, sound: "none" | "bell" = "none") => ({
  mode: "down" as const,
  seconds,
  sound,
})

const opened: Array<{ close: () => Promise<void> | void }> = []

export const closeWorlds = async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
}

export const openRoutineWorld = async (areaName = "Work") => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const workspaceId = WORKSPACES.mine
  const repos = makeRepos(handle.db, workspaceId)
  const area = await caller.areas.ensureDefault({ ...mine, workspaceName: areaName })

  const createMany = (rows: ActivityInput[], logged?: LoggedInput[]) =>
    caller.activities.createMany({ ...mine, activities: rows, logged })

  const activities = {
    createMany,
    insertMany: (rows: ActivityInput[]) => createMany(rows),
    addSeries: (parentId: string, holder: HolderInput, repeats: RepeatInput[], logged?: SpanInput[]) =>
      caller.activities.addSeries({ ...mine, parentId, holder, repeats, logged }),
    byId: (id: string) => caller.activities.byId({ ...mine, id }),
    children: (id: string) => repos.activities.children(id),
    setStatus: (id: string, status: ActivityStatus) =>
      caller.activities.setStatus({ ...mine, id, status }),
    toggleDone: (id: string) => caller.activities.toggleDone({ ...mine, id }),
    setTimer: (id: string, timer: TimerConfig | null) =>
      caller.activities.setTimer({ ...mine, id, timer }),
    changeType: (id: string, typeId: string | null) =>
      caller.activities.changeType({ ...mine, id, typeId }),
    logTime: (sessions: LoggedInput[]) => caller.activities.logTime({ ...mine, sessions }),
    delete: (id: string) => caller.activities.delete({ ...mine, id }),
    restore: (id: string) => caller.activities.restore({ ...mine, id }),
  }

  const state = (activityId: string) => caller.routines.state({ ...mine, activityId })

  const routines = {
    apply: (
      activityId: string,
      action: RoutineAction,
      within: string | null = null,
      reopen: string | null = null
    ) => caller.routines.act({ ...mine, activityId, action, within, reopen }),
    state,
    // What a page reads: the stored routine rolled forward to the clock, nothing written.
    session: async (activityId: string, within: string | null = null) => {
      const stored = await state(activityId)
      return stored
        ? sessionOf(stored.root, stored.run, toSeconds(parseUtc(now())), uuidV7, within)
        : null
    },
    active: () => caller.routines.active(mine),
    playingRoutineId: () => caller.routines.playingRoutineId(mine),
    move: (id: string, parentId: string | null) => caller.routines.move({ ...mine, id, parentId }),
    // Every user's Done goes through this, as activities.setStatus does; it also hands back
    // the timer time it discarded, which the Add time form is offered.
    setStatus: (id: string, status: ActivityStatus, completedAt: UtcDatetime | null = null) =>
      handle.withTransaction((tx) =>
        setStatusInTx(makeRepos(tx, workspaceId), workspaceId, id, status, completedAt)
      ),
  }

  const entries = {
    list: (activityId: string) => caller.timeEntries.list({ ...mine, activityId }),
    running: () => caller.timeEntries.running(mine),
    log: (sessions: LoggedInput[]) => caller.timeEntries.log({ ...mine, sessions }),
    listAll: () => repos.timeEntries.listAll(),
    insert: (entry: Omit<NewTimeEntryRecord, "workspaceId" | "reconciledEnd" | "loggedAt">) =>
      repos.timeEntries.insert({ workspaceId, reconciledEnd: null, loggedAt: null, ...entry }),
    // Any entry by id, even one on an activity that's gone.
    raw: async (id: string) => {
      const [row] = await handle.db.select().from(timeEntries).where(eq(timeEntries.id, id))
      return row ?? null
    },
  }

  const types = {
    create: async (input: { name: string; color: TypeColor }) => {
      const id = uuidV7()
      await caller.activityTypes.create({ ...mine, id, ...input })
      return { id, name: input.name }
    },
    update: (id: string, changes: { timer: TimerConfig | null }) =>
      caller.activityTypes.update({ ...mine, id, ...changes }),
  }

  // The stored run, hidden or not, as Dexie's routineRuns.get read it.
  const runRow = (id: string) => repos.routineRuns.byIdIncludingDeleted(id)

  return { handle, caller, repos, area, activities, routines, entries, types, runRow }
}

import {
  MutationObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query"
import { runningEntry } from "@knight-os/data/domain"
import { dataRouter, type DataRouter } from "@knight-os/data/router"
import { openDataCaller, WORKSPACES } from "@knight-os/data/testing"
import {
  createTRPCClient,
  unstable_localLink,
  type TRPCClient,
} from "@trpc/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { armRoutine, disarmRoutine, isArmed } from "@/activities/timer-runner"
import { registerActiveProvider } from "@/editor/active-providers"
import {
  useDeleteActivity,
  useRoutineAction,
  useSetActivityDueDate,
  useSetActivityGoal,
  useSetActivityStatus,
  useToggleActivityDone,
} from "./activity-mutations"
import {
  activityListQuery,
  activityQuery,
  activeRoutineQuery,
  activitySummaryQuery,
  areasQuery,
  routineQuery,
} from "./activity-queries"
import { useSaveGoalTitle, useSetGoalStatus } from "./goal-mutations"
import { goalListQuery, goalQuery } from "./goal-queries"
import {
  useDeleteDocument,
  useDeleteFolder,
  useRenameDocument,
  useRenameFolder,
} from "./notebook-mutations"
import {
  documentQuery,
  folderQuery,
  notebookTreeQuery,
} from "./notebook-queries"
import {
  applyPatches,
  invalidateAll,
  optimisticMutationOptions,
  patch,
  rollback,
} from "./optimistic"
import { applyRoutine, resyncRunningRoutine } from "./routine-sync"

// Spied on to see what a resync arms; it still arms for real.
vi.mock("@/activities/timer-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/activities/timer-runner")>()
  return { ...actual, armRoutine: vi.fn(actual.armRoutine) }
})

// The hooks only wrap mutation options, so each one is driven by a MutationObserver here.
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useMutation: (options: unknown) => options,
}))

type Hold = { release: () => void; refuse: () => void }

const { server, callable } = vi.hoisted(() => {
  const server = {
    client: null as unknown,
    // A procedure listed here waits for the test to let it through or refuse it.
    held: new Map<string, Promise<"release" | "refuse">>(),
    // A procedure listed here runs, then its answer waits for the test to let it through.
    heldReplies: new Map<string, Promise<void>>(),
    called: [] as string[],
    answered: [] as string[],
  }

  // A refusal from the server, not a dropped connection.
  const refusal = () =>
    Object.assign(new Error("Refused"), { name: "TRPCClientError" })

  const procedure = (path: string[]) =>
    path.reduce<unknown>(
      (node, key) => Reflect.get(node as object, key),
      server.client
    )

  const callable = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_, key: string) => {
        if (key === "mutate" || key === "query") {
          return async (input: unknown) => {
            server.called.push(path.join("."))
            const gate = server.held.get(path.join("."))
            if (gate && (await gate) === "refuse") throw refusal()
            const target = procedure(path) as Record<
              string,
              (input: unknown) => unknown
            >
            const answer = await target[key](input)
            server.answered.push(path.join("."))
            await server.heldReplies.get(path.join("."))
            return answer
          }
        }
        return callable([...path, key])
      },
    })

  return { server, callable }
})

vi.mock("@/trpc/data-client", () => ({ dataClient: callable([]) }))

const opened: { close: () => Promise<void> }[] = []

// Arming the timer listens for the first gesture to unlock audio.
beforeEach(() => {
  vi.stubGlobal("document", { addEventListener: () => undefined })
})

afterEach(async () => {
  vi.useRealTimers()
  disarmRoutine(workspace)
  vi.unstubAllGlobals()
  server.client = null
  server.held.clear()
  server.heldReplies.clear()
  server.called = []
  server.answered = []
  vi.mocked(armRoutine).mockClear()
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const workspace = WORKSPACES.mine

const open = async () => {
  const { handle, context, caller } = await openDataCaller()
  opened.push(handle)
  server.client = createTRPCClient<DataRouter>({
    links: [
      unstable_localLink({
        router: dataRouter,
        createContext: () => Promise.resolve(context),
      }),
    ],
  }) satisfies TRPCClient<DataRouter>
  return caller
}

const hold = (path: string): Hold => {
  const control: Hold = { release: () => undefined, refuse: () => undefined }
  server.held.set(
    path,
    new Promise((resolve) => {
      control.release = () => resolve("release")
      control.refuse = () => resolve("refuse")
    })
  )
  return control
}

const holdReply = (path: string) => {
  let release = () => undefined as void
  server.heldReplies.set(
    path,
    new Promise<void>((resolve) => {
      release = resolve
    })
  )
  return { release: () => release() }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const waitFor = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await tick()
  expect(check()).toBe(true)
}

// Runs the mutation up to the point the cache shows it, then lets the test settle it.
const start = <TVariables>(
  queryClient: QueryClient,
  options: unknown,
  variables: TVariables
) => {
  const observer = new MutationObserver<unknown, Error, TVariables>(
    queryClient,
    options as ConstructorParameters<
      typeof MutationObserver<unknown, Error, TVariables>
    >[1]
  )
  return observer.mutate(variables).catch((error: unknown) => error)
}

type Caller = Awaited<ReturnType<typeof open>>

const seedActivity = async (caller: Caller, id: string, title = "Spar") => {
  const area = await caller.areas.ensureDefault({
    workspace,
    workspaceName: "Knight Life",
  })
  await caller.activities.createMany({
    workspace,
    activities: [
      {
        id,
        areaId: area.id,
        goalId: null,
        parentId: null,
        title,
        status: "todo",
        origin: null,
      },
    ],
  })
  return area
}

const cachedStatus = (queryClient: QueryClient, id: string) =>
  queryClient.getQueryData(activityQuery(workspace, id).queryKey)?.activity
    .status

describe("activity changes show at once", () => {
  it("ticks an activity done and keeps it when the server agrees", async () => {
    const caller = await open()
    await seedActivity(caller, "a1")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activityQuery(workspace, "a1"))
    await queryClient.fetchQuery(activitySummaryQuery(workspace, "a1"))
    const gate = hold("activities.toggleDone")

    const done = start(queryClient, useToggleActivityDone(workspace), "a1")
    await waitFor(() => cachedStatus(queryClient, "a1") === "done")
    expect(
      queryClient.getQueryData(activitySummaryQuery(workspace, "a1").queryKey)
        ?.status
    ).toBe("done")

    gate.release()
    await done
    expect(cachedStatus(queryClient, "a1")).toBe("done")
    expect(
      (await caller.activities.byId({ workspace, id: "a1" }))?.status
    ).toBe("done")
  })

  it("puts the status back when the server refuses it", async () => {
    const caller = await open()
    const area = await seedActivity(caller, "a2")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activityQuery(workspace, "a2"))
    await queryClient.fetchQuery(
      areasQuery({ slug: workspace, name: "Knight Life" })
    )
    const openCount = () =>
      queryClient
        .getQueryData(
          areasQuery({ slug: workspace, name: "Knight Life" }).queryKey
        )
        ?.find((row) => row.id === area.id)?.openCount
    expect(openCount()).toBe(1)
    const gate = hold("activities.setStatus")

    const change = start(
      queryClient,
      useSetActivityStatus(workspace, () => undefined),
      {
        id: "a2",
        status: "canceled" as const,
      }
    )
    await waitFor(() => cachedStatus(queryClient, "a2") === "canceled")
    expect(openCount()).toBe(0)

    gate.refuse()
    await change
    expect(cachedStatus(queryClient, "a2")).toBe("todo")
    expect(openCount()).toBe(1)
  })

  it("moves an activity into a goal and back out when refused", async () => {
    const caller = await open()
    await seedActivity(caller, "a3")
    const goal = await caller.goals.create({ workspace, title: "Get fit" })
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activityQuery(workspace, "a3"))
    await queryClient.fetchQuery(activityListQuery(workspace))
    const goalOf = () =>
      queryClient.getQueryData(activityQuery(workspace, "a3").queryKey)
        ?.activity.goalId
    const listedGoalOf = () =>
      queryClient
        .getQueryData(activityListQuery(workspace).queryKey)
        ?.find((row) => row.id === "a3")?.goalId
    const gate = hold("activities.setGoal")

    const change = start(queryClient, useSetActivityGoal(workspace), {
      id: "a3",
      goalId: goal.id,
    })
    await waitFor(() => goalOf() === goal.id)
    expect(listedGoalOf()).toBe(goal.id)

    gate.refuse()
    await change
    expect(goalOf()).toBeNull()
    expect(listedGoalOf()).toBeNull()
  })

  it("sets a due date at once and keeps the server's answer", async () => {
    const caller = await open()
    await seedActivity(caller, "a4")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activityQuery(workspace, "a4"))
    const gate = hold("activities.setDueDate")

    const change = start(queryClient, useSetActivityDueDate(workspace), {
      id: "a4",
      dueDate: "2026-12-24",
    })
    await waitFor(
      () =>
        queryClient.getQueryData(activityQuery(workspace, "a4").queryKey)
          ?.activity.dueDate === "2026-12-24"
    )

    gate.release()
    await change
    expect(
      (await caller.activities.byId({ workspace, id: "a4" }))?.dueDate
    ).toBe("2026-12-24")
  })

  it("drops a deleted activity from the list and brings it back when refused", async () => {
    const caller = await open()
    await seedActivity(caller, "a5")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activityListQuery(workspace))
    const listed = () =>
      queryClient
        .getQueryData(activityListQuery(workspace).queryKey)
        ?.some((row) => row.id === "a5")
    const gate = hold("activities.delete")

    const removal = start(
      queryClient,
      useDeleteActivity(workspace, "a5"),
      undefined
    )
    await waitFor(() => listed() === false)

    gate.refuse()
    await removal
    expect(listed()).toBe(true)
  })
})

describe("the routine timer shows a tap at once", () => {
  const running = (queryClient: QueryClient, id: string) => {
    const state = queryClient.getQueryData(routineQuery(workspace, id).queryKey)
    return state
      ? runningEntry(state.run) !== undefined &&
          runningEntry(state.run) !== null
      : false
  }

  const timed = async (caller: Caller, id: string) => {
    await seedActivity(caller, id, "Practice")
    await caller.activities.setTimer({
      workspace,
      id,
      timer: { mode: "down", seconds: 600, sound: "bell" },
    })
  }

  it("plays, then pauses, each before the server answers", async () => {
    const caller = await open()
    await timed(caller, "r1")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(routineQuery(workspace, "r1"))
    expect(running(queryClient, "r1")).toBe(false)

    const playGate = hold("routines.act")
    const play = start(queryClient, useRoutineAction(workspace), {
      activityId: "r1",
      action: { kind: "playAll" as const },
    })
    await waitFor(() => running(queryClient, "r1"))
    playGate.release()
    await play
    expect(running(queryClient, "r1")).toBe(true)

    const pauseGate = hold("routines.act")
    const pause = start(queryClient, useRoutineAction(workspace), {
      activityId: "r1",
      action: { kind: "pause" as const },
    })
    await waitFor(() => !running(queryClient, "r1"))
    pauseGate.release()
    await pause
    expect(running(queryClient, "r1")).toBe(false)
  })

  it("disarms once it catches up with a pause made on another device", async () => {
    const caller = await open()
    await timed(caller, "r3")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r3",
      action: { kind: "playAll" },
    })
    expect(isArmed(workspace, "r3")).toBe(true)

    await caller.routines.act({
      workspace,
      activityId: "r3",
      action: { kind: "pause" },
    })
    expect(isArmed(workspace, "r3")).toBe(true)

    await resyncRunningRoutine(queryClient, workspace, true)
    expect(isArmed(workspace, "r3")).toBe(false)
  })

  it("reads the routine again once a pause made elsewhere disarms it, so it stops ticking", async () => {
    const caller = await open()
    await timed(caller, "r4")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r4",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r4"))
    expect(running(queryClient, "r4")).toBe(true)

    await caller.routines.act({ workspace, activityId: "r4", action: { kind: "pause" } })
    await resyncRunningRoutine(queryClient, workspace, false)

    expect(isArmed(workspace, "r4")).toBe(false)
    expect(
      queryClient.getQueryState(routineQuery(workspace, "r4").queryKey)?.isInvalidated
    ).toBe(true)
    await queryClient.fetchQuery(routineQuery(workspace, "r4"))
    expect(running(queryClient, "r4")).toBe(false)
  })

  it("reads the routine again when it's only cached as running, with nothing armed", async () => {
    const caller = await open()
    await timed(caller, "r5")
    await caller.routines.act({ workspace, activityId: "r5", action: { kind: "playAll" } })
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(activeRoutineQuery(workspace))
    expect(isArmed(workspace, "r5")).toBe(false)

    await caller.routines.act({ workspace, activityId: "r5", action: { kind: "pause" } })
    await resyncRunningRoutine(queryClient, workspace, false)

    expect(
      queryClient.getQueryState(activeRoutineQuery(workspace).queryKey)?.isInvalidated
    ).toBe(true)
  })

  it("writes nothing on return while the same routine is still armed", async () => {
    const caller = await open()
    await timed(caller, "r6")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r6",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r6"))

    // A write would wait on this gate forever.
    const gate = hold("routines.act")
    await resyncRunningRoutine(queryClient, workspace, false)
    gate.release()

    expect(isArmed(workspace, "r6")).toBe(true)
    expect(
      queryClient.getQueryState(routineQuery(workspace, "r6").queryKey)?.isInvalidated
    ).toBe(true)
  })

  it("re-arms a skip made on another device on return, without writing", async () => {
    const caller = await open()
    const area = await seedActivity(caller, "r7", "Practice")
    await caller.activities.createMany({
      workspace,
      activities: ["r7a", "r7b"].map((id) => ({
        id,
        areaId: area.id,
        goalId: null,
        parentId: "r7",
        title: id === "r7a" ? "Scales" : "Pieces",
        status: "todo" as const,
        origin: null,
      })),
    })
    for (const id of ["r7a", "r7b"]) {
      await caller.activities.setTimer({
        workspace,
        id,
        timer: { mode: "down", seconds: 600, sound: "bell" },
      })
    }
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r7",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r7"))
    const armedCues = () =>
      vi.mocked(armRoutine).mock.lastCall?.[0].cues.map((each) => each.cue)
    expect(armedCues()).toEqual(["work", "finish"])

    await caller.routines.act({ workspace, activityId: "r7", action: { kind: "next" } })
    server.called = []
    await resyncRunningRoutine(queryClient, workspace, false)

    expect(server.called).not.toContain("routines.act")
    expect(armedCues()).toEqual(["finish"])
    expect(isArmed(workspace, "r7")).toBe(true)
    expect(queryClient.getQueryData(routineQuery(workspace, "r7").queryKey)).toEqual(
      await caller.routines.state({ workspace, activityId: "r7" })
    )
    expect(
      queryClient.getQueryState(routineQuery(workspace, "r7").queryKey)?.isInvalidated
    ).toBe(true)
  })

  it("keeps a pause that landed while a read on return was out", async () => {
    const caller = await open()
    await timed(caller, "r8")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r8",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r8"))

    server.answered = []
    const reply = holdReply("routines.state")
    const resync = resyncRunningRoutine(queryClient, workspace, false)
    await waitFor(() => server.answered.includes("routines.state"))
    await applyRoutine(queryClient, workspace, {
      activityId: "r8",
      action: { kind: "pause" },
    })
    reply.release()
    await resync

    expect(isArmed(workspace, "r8")).toBe(false)
    expect(running(queryClient, "r8")).toBe(false)
  })

  it("keeps a pause still on its way over a read on return that lands first", async () => {
    const caller = await open()
    await timed(caller, "r9")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r9",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r9"))

    server.called = []
    const read = hold("routines.state")
    const resync = resyncRunningRoutine(queryClient, workspace, false)
    await waitFor(() => server.called.includes("routines.state"))
    const pauseGate = hold("routines.act")
    const pause = start(queryClient, useRoutineAction(workspace), {
      activityId: "r9",
      action: { kind: "pause" as const },
    })
    await waitFor(() => !running(queryClient, "r9"))
    read.release()
    await resync

    expect(running(queryClient, "r9")).toBe(false)
    expect(isArmed(workspace, "r9")).toBe(true)

    pauseGate.release()
    await pause
    expect(isArmed(workspace, "r9")).toBe(false)
    expect(running(queryClient, "r9")).toBe(false)
    expect(
      runningEntry((await caller.routines.state({ workspace, activityId: "r9" }))!.run)
    ).toBeNull()
  })

  it("lets a newer read on return win over an older one across a pause made elsewhere", async () => {
    const caller = await open()
    await timed(caller, "r11")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r11",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r11"))

    server.called = []
    server.answered = []
    const olderReply = holdReply("routines.state")
    const older = resyncRunningRoutine(queryClient, workspace, false)
    await waitFor(() => server.answered.includes("routines.state"))

    const newerRead = hold("routines.state")
    const newer = resyncRunningRoutine(queryClient, workspace, false)
    await waitFor(
      () => server.called.filter((path) => path === "routines.state").length === 2
    )
    await caller.routines.act({ workspace, activityId: "r11", action: { kind: "pause" } })
    const newerReply = holdReply("routines.state")
    newerRead.release()
    await waitFor(
      () => server.answered.filter((path) => path === "routines.state").length === 2
    )

    olderReply.release()
    await older
    newerReply.release()
    await newer

    expect(isArmed(workspace, "r11")).toBe(false)
  })

  it("keeps a countdown started while the server was asked what's playing", async () => {
    const caller = await open()
    await timed(caller, "r12")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(routineQuery(workspace, "r12"))

    server.answered = []
    const reply = holdReply("routines.playingRoutineId")
    const resync = resyncRunningRoutine(queryClient, workspace, false)
    await waitFor(() => server.answered.includes("routines.playingRoutineId"))
    await applyRoutine(queryClient, workspace, {
      activityId: "r12",
      action: { kind: "playAll" },
    })
    expect(isArmed(workspace, "r12")).toBe(true)

    reply.release()
    await resync

    expect(isArmed(workspace, "r12")).toBe(true)
  })

  it("drops a superseded resync sync reply after a newer resync saw nothing playing", async () => {
    const caller = await open()
    await timed(caller, "r13")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r13",
      action: { kind: "playAll" },
    })
    await queryClient.fetchQuery(routineQuery(workspace, "r13"))

    server.answered = []
    const olderSyncReply = holdReply("routines.act")
    const older = resyncRunningRoutine(queryClient, workspace, true)
    await waitFor(() => server.answered.includes("routines.act"))

    await caller.routines.act({
      workspace,
      activityId: "r13",
      action: { kind: "pause" },
    })
    await resyncRunningRoutine(queryClient, workspace, false)
    await queryClient.fetchQuery(routineQuery(workspace, "r13"))
    expect(isArmed(workspace, "r13")).toBe(false)
    expect(running(queryClient, "r13")).toBe(false)

    olderSyncReply.release()
    await older

    expect(isArmed(workspace, "r13")).toBe(false)
    expect(running(queryClient, "r13")).toBe(false)
  })

  it("writes the finish a countdown reached while away instead of dropping it", async () => {
    const caller = await open()
    await timed(caller, "r10")
    const queryClient = new QueryClient()
    await applyRoutine(queryClient, workspace, {
      activityId: "r10",
      action: { kind: "playAll" },
    })
    expect(isArmed(workspace, "r10")).toBe(true)

    // Only the clock moves on, so the armed hand-over's own timeout hasn't fired.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.now() + 700_000)
    server.called = []
    await resyncRunningRoutine(queryClient, workspace, false)

    expect(server.called).toContain("routines.act")
    expect(
      runningEntry((await caller.routines.state({ workspace, activityId: "r10" }))!.run)
    ).toBeNull()
    expect(isArmed(workspace, "r10")).toBe(false)
  })

  it("stops showing it playing when the server refuses", async () => {
    const caller = await open()
    await timed(caller, "r2")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(routineQuery(workspace, "r2"))
    const gate = hold("routines.act")

    const play = start(queryClient, useRoutineAction(workspace), {
      activityId: "r2",
      action: { kind: "playAll" as const },
    })
    await waitFor(() => running(queryClient, "r2"))

    gate.refuse()
    await play
    expect(running(queryClient, "r2")).toBe(false)
  })
})

describe("goal changes show at once", () => {
  it("changes the status everywhere and puts it back when refused", async () => {
    const caller = await open()
    const goal = await caller.goals.create({ workspace, title: "Read more" })
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(goalQuery(workspace, goal.id))
    await queryClient.fetchQuery(goalListQuery(workspace))
    const status = () =>
      queryClient.getQueryData(goalQuery(workspace, goal.id).queryKey)?.status
    const listedStatus = () =>
      queryClient
        .getQueryData(goalListQuery(workspace).queryKey)
        ?.find((row) => row.id === goal.id)?.status
    const before = status()
    const gate = hold("goals.setStatus")

    const change = start(
      queryClient,
      useSetGoalStatus(workspace, goal.id),
      "achieved" as const
    )
    await waitFor(() => status() === "achieved")
    expect(listedStatus()).toBe("achieved")

    gate.refuse()
    await change
    expect(status()).toBe(before)
    expect(listedStatus()).toBe(before)
  })

  it("saves the title trimmed and puts the old one back when refused", async () => {
    const caller = await open()
    const goal = await caller.goals.create({ workspace, title: "Run" })
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(goalQuery(workspace, goal.id))
    const title = () =>
      queryClient.getQueryData(goalQuery(workspace, goal.id).queryKey)?.title

    const kept = hold("goals.saveTitle")
    const save = start(
      queryClient,
      useSaveGoalTitle(workspace, goal.id),
      "  Run a marathon "
    )
    await waitFor(() => title() === "Run a marathon")
    kept.release()
    await save

    const refused = hold("goals.saveTitle")
    const retitle = start(
      queryClient,
      useSaveGoalTitle(workspace, goal.id),
      "Walk"
    )
    await waitFor(() => title() === "Walk")
    refused.refuse()
    await retitle
    expect(title()).toBe("Run a marathon")
  })
})

describe("notebook changes show at once", () => {
  const documentIn = async (caller: Caller, title: string) => {
    const folder = await caller.folders.create({ workspace, name: "Training" })
    const document = await caller.documents.create({
      workspace,
      folderId: folder.id,
      title,
    })
    return { folder, document }
  }

  it("renames a document in the tree and its page, and pulls an open editor's body", async () => {
    const caller = await open()
    const { document } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    await queryClient.fetchQuery(documentQuery(workspace, document.id))
    const pullNow = vi.fn(() => Promise.resolve())
    const unregister = registerActiveProvider(
      { kind: "document", id: document.id },
      { pullNow }
    )
    const treeTitle = () =>
      queryClient
        .getQueryData(notebookTreeQuery(workspace).queryKey)
        ?.documents.find((row) => row.id === document.id)?.title
    const gate = hold("documents.rename")

    const rename = start(queryClient, useRenameDocument(workspace), {
      id: document.id,
      title: "Season plan",
    })
    await waitFor(() => treeTitle() === "Season plan")
    expect(
      queryClient.getQueryData(documentQuery(workspace, document.id).queryKey)
        ?.title
    ).toBe("Season plan")
    expect(pullNow).not.toHaveBeenCalled()

    gate.release()
    await rename
    unregister()
    expect(pullNow).toHaveBeenCalledOnce()
  })

  it("puts a document's title back when the rename is refused, without pulling", async () => {
    const caller = await open()
    const { document } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    const pullNow = vi.fn(() => Promise.resolve())
    const unregister = registerActiveProvider(
      { kind: "document", id: document.id },
      { pullNow }
    )
    const treeTitle = () =>
      queryClient
        .getQueryData(notebookTreeQuery(workspace).queryKey)
        ?.documents.find((row) => row.id === document.id)?.title
    const gate = hold("documents.rename")

    const rename = start(queryClient, useRenameDocument(workspace), {
      id: document.id,
      title: "Season plan",
    })
    await waitFor(() => treeTitle() === "Season plan")
    gate.refuse()
    await rename
    unregister()
    expect(treeTitle()).toBe("Plan")
    expect(pullNow).not.toHaveBeenCalled()
  })

  it("renames a folder in the tree and on its page, and puts it back when refused", async () => {
    const caller = await open()
    const { folder } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    await queryClient.fetchQuery(folderQuery(workspace, folder.id))
    const pageName = () =>
      queryClient.getQueryData(folderQuery(workspace, folder.id).queryKey)
        ?.folder.name
    const gate = hold("folders.rename")

    const rename = start(queryClient, useRenameFolder(workspace), {
      id: folder.id,
      name: "Gym",
    })
    await waitFor(() => pageName() === "Gym")
    gate.refuse()
    await rename
    expect(pageName()).toBe("Training")
  })

  it("removes a deleted document from the tree and puts it back when refused", async () => {
    const caller = await open()
    const { document } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    const inTree = () =>
      queryClient
        .getQueryData(notebookTreeQuery(workspace).queryKey)
        ?.documents.some((row) => row.id === document.id)
    const gate = hold("documents.delete")

    const removal = start(
      queryClient,
      useDeleteDocument(workspace),
      document.id
    )
    await waitFor(() => inTree() === false)
    gate.refuse()
    await removal
    expect(inTree()).toBe(true)
  })

  it("removes a deleted folder with its documents, and keeps them gone when it's deleted", async () => {
    const caller = await open()
    const { folder, document } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    const tree = () =>
      queryClient.getQueryData(notebookTreeQuery(workspace).queryKey)
    const gate = hold("folders.delete")

    const removal = start(queryClient, useDeleteFolder(workspace), folder.id)
    await waitFor(
      () => tree()?.folders.some((row) => row.id === folder.id) === false
    )
    expect(tree()?.documents.some((row) => row.id === document.id)).toBe(false)

    gate.release()
    await removal
    expect(await caller.folders.byId({ workspace, id: folder.id })).toBeNull()
  })

  it("brings a folder and its documents back when the delete is refused", async () => {
    const caller = await open()
    const { folder, document } = await documentIn(caller, "Plan")
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(notebookTreeQuery(workspace))
    const tree = () =>
      queryClient.getQueryData(notebookTreeQuery(workspace).queryKey)
    const gate = hold("folders.delete")

    const removal = start(queryClient, useDeleteFolder(workspace), folder.id)
    await waitFor(
      () => tree()?.folders.some((row) => row.id === folder.id) === false
    )
    gate.refuse()
    await removal
    expect(tree()?.folders.some((row) => row.id === folder.id)).toBe(true)
    expect(tree()?.documents.some((row) => row.id === document.id)).toBe(true)
  })
})

describe("areasQuery", () => {
  it("creates the default area for a new workspace", async () => {
    const caller = await open()
    expect(await caller.areas.list({ workspace })).toEqual([])
    const queryClient = new QueryClient()

    const areas = await queryClient.fetchQuery(
      areasQuery({ slug: workspace, name: "Knight Life" })
    )

    expect(areas).toHaveLength(1)
    expect(areas[0]).toMatchObject({ openCount: 0 })
    expect(await caller.areas.list({ workspace })).toHaveLength(1)
  })

  it("adds each area's open activity count, leaving out closed ones", async () => {
    const caller = await open()
    const area = await seedActivity(caller, "c1")
    await caller.activities.createMany({
      workspace,
      activities: [
        {
          id: "c2",
          areaId: area.id,
          goalId: null,
          parentId: null,
          title: "Two",
          status: "progress",
          origin: null,
        },
        {
          id: "c3",
          areaId: area.id,
          goalId: null,
          parentId: null,
          title: "Three",
          status: "done",
          origin: null,
        },
      ],
    })
    const queryClient = new QueryClient()

    const areas = await queryClient.fetchQuery(
      areasQuery({ slug: workspace, name: "Knight Life" })
    )

    expect(areas).toEqual([
      expect.objectContaining({ id: area.id, openCount: 2 }),
    ])
  })
})

describe("changes in flight together", () => {
  const LIST = ["overlap", "list"] as const

  type Deferred = { resolve: () => void; reject: () => void }

  const tagMutation = () => {
    const calls = new Map<string, Deferred>()
    const options = optimisticMutationOptions<string, null>({
      mutationFn: (tag) =>
        new Promise<null>((resolve, reject) => {
          calls.set(tag, {
            resolve: () => resolve(null),
            reject: () => reject(new Error("Refused")),
          })
        }),
      patches: (tag) => [patch<string[]>([...LIST], (tags) => [...tags, tag])],
      invalidates: () => [],
      onError: () => undefined,
    })
    return { calls, options }
  }

  type Tagged = ReturnType<typeof tagMutation> & { queryClient: QueryClient }

  // Resolves once the change is on screen, with the mutation itself left to settle.
  const begin = async (tagged: Tagged, tag: string) => {
    const done = start(tagged.queryClient, tagged.options, tag)
    await waitFor(() => tagged.calls.has(tag))
    return { done }
  }

  const setup = () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData([...LIST], [])
    const tagged: Tagged = { ...tagMutation(), queryClient }
    const shown = () => queryClient.getQueryData<string[]>([...LIST])
    return { tagged, shown }
  }

  it("keeps the second change when the first is refused, and never brings the first back", async () => {
    const { tagged, shown } = setup()
    const first = await begin(tagged, "practice")
    const second = await begin(tagged, "review")
    expect(shown()).toEqual(["practice", "review"])

    tagged.calls.get("practice")?.reject()
    await first.done
    expect(shown()).toEqual(["review"])

    tagged.calls.get("review")?.reject()
    await second.done
    expect(shown()).toEqual([])
  })

  it("keeps the second change once it lands after the first was refused", async () => {
    const { tagged, shown } = setup()
    const first = await begin(tagged, "practice")
    const second = await begin(tagged, "review")

    tagged.calls.get("practice")?.reject()
    await first.done
    tagged.calls.get("review")?.resolve()
    await second.done
    expect(shown()).toEqual(["review"])
  })

  it("goes back to the first change, not before it, when it landed and the second is refused", async () => {
    const { tagged, shown } = setup()
    const first = await begin(tagged, "practice")
    const second = await begin(tagged, "review")

    tagged.calls.get("practice")?.resolve()
    await first.done
    expect(shown()).toEqual(["practice", "review"])
    tagged.calls.get("review")?.reject()
    await second.done
    expect(shown()).toEqual(["practice"])
  })

  it("holds a settled change's refetch until an overlapping change in flight settles", async () => {
    const queryClient = new QueryClient()
    const ITEM = ["overlap", "item"] as const
    let stored = { name: "Practice", icon: "dot" }
    const fetches = vi.fn(() => Promise.resolve({ ...stored }))
    const observer = new QueryObserver(queryClient, { queryKey: [...ITEM], queryFn: fetches })
    const unsubscribe = observer.subscribe(() => undefined)
    await waitFor(() => queryClient.getQueryData([...ITEM]) !== undefined)
    fetches.mockClear()

    type Item = typeof stored
    type Change = Partial<Item>
    const gates = new Map<string, () => void>()
    const options = optimisticMutationOptions<Change, null>({
      mutationFn: (change) =>
        new Promise<null>((resolve) => {
          gates.set(Object.keys(change)[0], () => {
            stored = { ...stored, ...change }
            resolve(null)
          })
        }),
      patches: (change) => [patch<Item>([...ITEM], (item) => ({ ...item, ...change }))],
      invalidates: () => [["overlap"]],
      onError: () => undefined,
    })
    const shown = () => queryClient.getQueryData<Item>([...ITEM])

    const rename = start(queryClient, options, { name: "Review" })
    await waitFor(() => gates.has("name"))
    const icon = start(queryClient, options, { icon: "star" })
    await waitFor(() => gates.has("icon"))
    expect(shown()).toEqual({ name: "Review", icon: "star" })

    gates.get("name")?.()
    await rename
    expect(fetches).not.toHaveBeenCalled()
    expect(shown()).toEqual({ name: "Review", icon: "star" })

    gates.get("icon")?.()
    await icon
    expect(fetches).toHaveBeenCalledTimes(1)
    expect(shown()).toEqual({ name: "Review", icon: "star" })
    unsubscribe()
  })

  it("holds a refetch asked for after a change settles until an overlapping change in flight settles", async () => {
    const queryClient = new QueryClient()
    const ITEM = ["overlap", "item"] as const
    let stored = { name: "Practice", icon: "dot" }
    const fetches = vi.fn(() => Promise.resolve({ ...stored }))
    const observer = new QueryObserver(queryClient, { queryKey: [...ITEM], queryFn: fetches })
    const unsubscribe = observer.subscribe(() => undefined)
    await waitFor(() => queryClient.getQueryData([...ITEM]) !== undefined)
    fetches.mockClear()

    type Item = typeof stored
    let landRename = () => undefined as void
    const rename = optimisticMutationOptions<string, null>({
      mutationFn: (name) =>
        new Promise<null>((resolve) => {
          landRename = () => {
            stored = { ...stored, name }
            resolve(null)
          }
        }),
      patches: (name) => [patch<Item>([...ITEM], (item) => ({ ...item, name }))],
      invalidates: () => [],
      onError: () => undefined,
    })
    const followUp = optimisticMutationOptions<null, null>({
      mutationFn: () => Promise.resolve(null),
      invalidates: () => [],
      afterSettled: (client) => invalidateAll(client, [["overlap"]]),
    })
    const shown = () => queryClient.getQueryData<Item>([...ITEM])

    const renaming = start(queryClient, rename, "Review")
    await waitFor(() => shown()?.name === "Review")
    await start(queryClient, followUp, null)
    await tick()
    expect(fetches).not.toHaveBeenCalled()
    expect(shown()).toEqual({ name: "Review", icon: "dot" })

    landRename()
    await renaming
    await waitFor(() => fetches.mock.calls.length === 1)
    expect(shown()).toEqual({ name: "Review", icon: "dot" })
    unsubscribe()
  })

  it("holds a refetch asked for while a change is still cancelling reads", async () => {
    const queryClient = new QueryClient()
    const ITEM = ["overlap", "item"] as const
    const fetches = vi.fn(() => Promise.resolve({ name: "Practice" }))
    const observer = new QueryObserver(queryClient, { queryKey: [...ITEM], queryFn: fetches })
    const unsubscribe = observer.subscribe(() => undefined)
    await waitFor(() => queryClient.getQueryData([...ITEM]) !== undefined)
    fetches.mockClear()
    const shown = () => queryClient.getQueryData<{ name: string }>([...ITEM])

    const applying = applyPatches(queryClient, [
      patch<{ name: string }>([...ITEM], (item) => ({ ...item, name: "Review" })),
    ])
    const refetch = invalidateAll(queryClient, [["overlap"]])
    const pending = await applying
    await refetch
    await tick()

    expect(fetches).not.toHaveBeenCalled()
    expect(shown()).toEqual({ name: "Review" })

    rollback(queryClient, pending)
    await invalidateAll(queryClient, [])
    await waitFor(() => fetches.mock.calls.length === 1)
    expect(shown()).toEqual({ name: "Practice" })
    unsubscribe()
  })

  it("leaves a key the refused change never touched as the server last left it", async () => {
    const { tagged, shown } = setup()
    const queryClient = tagged.queryClient
    const first = await begin(tagged, "practice")
    tagged.calls.get("practice")?.resolve()
    await first.done
    queryClient.setQueryData([...LIST], ["practice", "from-server"])

    const other = optimisticMutationOptions<string, null>({
      mutationFn: () => Promise.reject(new Error("Refused")),
      patches: () => [patch<string[]>(["overlap", "other"], (tags) => tags)],
      invalidates: () => [],
      onError: () => undefined,
    })
    queryClient.setQueryData(["overlap", "other"], [])
    await start(queryClient, other, "x")
    expect(shown()).toEqual(["practice", "from-server"])
  })
})

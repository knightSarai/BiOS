import { QueryClient } from "@tanstack/react-query"
import { dataRouter, type DataRouter } from "@knight-os/data/router"
import { openDataCaller, WORKSPACES } from "@knight-os/data/testing"
import {
  createTRPCClient,
  unstable_localLink,
  type TRPCClient,
} from "@trpc/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ActivityChipSummary } from "@/editor/activity-bridge"
import { resyncRunningRoutine } from "@/data/routine-sync"
import { disarmRoutine, isArmed } from "./timer-runner"
import { createActivityBridge } from "./create-activity-bridge"

const server = vi.hoisted(() => ({
  client: null as TRPCClient<DataRouter> | null,
}))

// The bridge talks to the real data router, in memory, instead of over HTTP.
vi.mock("@/trpc/data-client", () => ({
  dataClient: new Proxy(
    {},
    {
      get: (_, key) => {
        if (!server.client) throw new Error("No data router is open")
        return Reflect.get(server.client, key) as unknown
      },
    }
  ),
}))

const opened: { close: () => Promise<void> }[] = []

// Arming the timer listens for the first gesture to unlock audio.
beforeEach(() => {
  vi.stubGlobal("document", { addEventListener: () => undefined })
})

afterEach(async () => {
  disarmRoutine(workspace)
  vi.unstubAllGlobals()
  server.client = null
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const pause = () => new Promise((resolve) => setTimeout(resolve, 10))

const waitFor = async <T>(read: () => Promise<T> | T) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read()
    if (value) return value
    await pause()
  }
  throw new Error("Timed out waiting for the condition")
}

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
  })
  return caller
}

const bridgeFor = (
  caller: Awaited<ReturnType<typeof open>>,
  parentId: string | null = null
) =>
  createActivityBridge({
    queryClient: new QueryClient(),
    workspace,
    origin: (blockId) => ({ kind: "document", documentId: "doc-1", blockId }),
    parentId,
    areaId: async () =>
      (
        await caller.areas.ensureDefault({
          workspace,
          workspaceName: "Knight Life",
        })
      ).id,
    open: () => undefined,
  })

describe("createActivityBridge", () => {
  it("shows a new chip as loading, never missing, until its activity exists", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    const seen: (ActivityChipSummary | null | undefined)[] = []
    bridge.create([
      { activityId: "act-1", title: "Spar", status: "todo", blockId: "b1" },
    ])
    const unsubscribe = bridge.observe("act-1", (summary) => seen.push(summary))

    await waitFor(() => seen.some((summary) => summary?.key === "KNI-1"))
    unsubscribe()
    expect(seen).not.toContain(null)
    expect(seen.at(-1)).toMatchObject({ key: "KNI-1", title: "Spar" })
  })

  it("records the status and where the activity was written", async () => {
    const caller = await open()
    bridgeFor(caller).create([
      { activityId: "act-2", title: "Weigh in", status: "done", blockId: "b9" },
    ])
    const row = await waitFor(() =>
      caller.activities.byId({ workspace, id: "act-2" })
    )
    expect(row).toMatchObject({
      status: "done",
      origin: { kind: "document", documentId: "doc-1", blockId: "b9" },
    })
  })

  it("ticks an activity done from its chip", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    bridge.create([
      { activityId: "act-3", title: "Stretch", status: "todo", blockId: null },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "act-3" }))
    bridge.toggleDone("act-3")
    await waitFor(
      async () =>
        (await caller.activities.byId({ workspace, id: "act-3" }))?.status ===
        "done"
    )
  })
})

describe("undo and redo of created activities", () => {
  it("deletes on undo and brings the same activity back on redo", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    bridge.create([
      { activityId: "act-4", title: "Spar", status: "todo", blockId: null },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "act-4" }))
    bridge.discard(["act-4"])
    await waitFor(
      async () =>
        (await caller.activities.byId({ workspace, id: "act-4" })) === null
    )
    bridge.restore(["act-4"])
    const back = await waitFor(() =>
      caller.activities.summary({ workspace, id: "act-4" })
    )
    expect(back).toMatchObject({ key: "KNI-1", title: "Spar" })
  })

  it("waits for creation when undo comes first, so nothing is left behind", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    bridge.create([
      { activityId: "act-5", title: "Run", status: "todo", blockId: null },
    ])
    bridge.discard(["act-5"])
    bridge.create([
      { activityId: "act-6", title: "Marker", status: "todo", blockId: null },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "act-6" }))
    expect(await caller.activities.byId({ workspace, id: "act-5" })).toBeNull()
  })

  it("leaves activities it did not create alone", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    const other = bridgeFor(caller)
    other.create([
      { activityId: "act-7", title: "Theirs", status: "todo", blockId: null },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "act-7" }))
    bridge.discard(["act-7"])
    bridge.create([
      { activityId: "act-8", title: "Marker", status: "todo", blockId: null },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "act-8" }))
    expect(
      await caller.activities.byId({ workspace, id: "act-7" })
    ).not.toBeNull()
  })
})

describe("the running routine after changes from a document", () => {
  const playing = async (
    caller: Awaited<ReturnType<typeof open>>,
    id: string
  ) => {
    await caller.activities.setTimer({
      workspace,
      id,
      timer: { mode: "down", seconds: 300, sound: "bell" },
    })
    await caller.routines.act({
      workspace,
      activityId: id,
      action: { kind: "playAll" },
    })
    await resyncRunningRoutine(new QueryClient(), workspace, true)
    expect(isArmed(workspace, id)).toBe(true)
  }

  it("disarms once a sub-activity written under the running one stops it", async () => {
    const caller = await open()
    bridgeFor(caller).create([
      { activityId: "review", title: "Review", status: "todo", blockId: "b1" },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "review" }))
    await playing(caller, "review")

    bridgeFor(caller, "review").create([
      {
        activityId: "diff",
        title: "Read the diff",
        status: "todo",
        blockId: "b2",
      },
    ])

    await waitFor(() => !isArmed(workspace, "review"))
  })

  it("disarms when undo deletes the activity that was playing", async () => {
    const caller = await open()
    const bridge = bridgeFor(caller)
    bridge.create([
      { activityId: "retro", title: "Retro", status: "todo", blockId: "b3" },
    ])
    await waitFor(() => caller.activities.byId({ workspace, id: "retro" }))
    await playing(caller, "retro")

    bridge.discard(["retro"])

    await waitFor(() => !isArmed(workspace, "retro"))
  })
})

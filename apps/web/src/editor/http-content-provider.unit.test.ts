import { applyChanges, ensureDrawing, readShapes } from "@knight-os/drawing"
import {
  base64ToBytes,
  buildReplaceTitleUpdate,
  bytesToBase64,
  computeContentHead,
  deriveContentFromUpdates,
  diffUpdatesV2,
  mergeUpdatesV2,
} from "@knight-os/data/content"
import {
  docSchemaVersion,
  DOCUMENT_FRAGMENT,
  META_MAP,
  SCHEMA_VERSION,
  titledContentUpdate,
  updateSchemaVersion,
  versionKey,
} from "@knight-os/editor-core"
import { TRPCClientError } from "@trpc/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as Y from "yjs"
import type { AppendContentInput, ContentTransport } from "./http-content-provider"

type Provider = typeof import("./http-content-provider")
type Connection = typeof import("@/data/connection")

const WORKSPACE = "ws-1"
const OWNER = { kind: "document", id: "doc-1" } as const

let browser: EventTarget
let page: EventTarget & { visibilityState: DocumentVisibilityState }
let navigatorStub: { onLine: boolean }

const load = async (): Promise<Provider & Connection> => {
  vi.resetModules()
  const [provider, connection] = await Promise.all([
    import("./http-content-provider"),
    import("@/data/connection"),
  ])
  return { ...provider, ...connection }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

type Failure = "network" | number | null

const failureFor = (failure: Failure) =>
  failure === "network"
    ? new TypeError("Failed to fetch")
    : TRPCClientError.from({
        error: {
          message: "No",
          code: -32603,
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: failure ?? 500 },
        },
      })

const createServer = (initial: Uint8Array[] = []) => {
  const rows = new Map<string, Uint8Array>()
  initial.forEach((update, index) => rows.set(`seed-${index}`, update))

  const state = {
    failure: null as Failure,
    derivedChanged: false,
  }
  const calls = {
    load: 0,
    diff: [] as Array<{ stateVector: string; head?: string }>,
    append: [] as AppendContentInput[],
    keepalive: [] as AppendContentInput[],
  }

  const head = () => computeContentHead([...rows.keys()])
  const updates = () => [...rows.values()]
  const fail = () => {
    if (state.failure !== null) throw failureFor(state.failure)
  }

  const store = (input: AppendContentInput) => {
    const previousHead = head()
    const inserted = !rows.has(input.id)
    if (inserted) rows.set(input.id, base64ToBytes(input.update))
    const { derived } = deriveContentFromUpdates(updates())
    return { head: head(), previousHead, inserted, derived, derivedChanged: state.derivedChanged }
  }

  // Answers on a later microtask, as a request would, and turns a throw into a rejection.
  const respond = <T>(handle: () => T) => Promise.resolve().then(handle)

  const transport: ContentTransport = {
    load: () => respond(() => {
      calls.load += 1
      fail()
      return { unchanged: false as const, head: head(), update: bytesToBase64(mergeUpdatesV2(updates())) }
    }),
    diff: (input) => respond(() => {
      calls.diff.push({ stateVector: input.stateVector, head: input.head })
      fail()
      const current = head()
      if (input.head === current) return { unchanged: true as const, head: current }
      const diff = diffUpdatesV2(updates(), base64ToBytes(input.stateVector))
      return { unchanged: false as const, head: current, update: bytesToBase64(diff) }
    }),
    append: (input) => respond(() => {
      calls.append.push(input)
      fail()
      return store(input)
    }),
    appendKeepalive: (input) => respond(() => {
      calls.keepalive.push(input)
      fail()
      return store(input)
    }),
  }

  const doc = () => {
    const ydoc = new Y.Doc()
    Y.applyUpdateV2(ydoc, mergeUpdatesV2(updates()))
    return ydoc
  }

  const remoteEdit = (edit: (ydoc: Y.Doc) => void) => {
    const ydoc = doc()
    const before = Y.encodeStateVector(ydoc)
    edit(ydoc)
    rows.set(`remote-${rows.size}`, Y.encodeStateAsUpdateV2(ydoc, before))
  }

  const append = (id: string, update: Uint8Array) => rows.set(id, update)

  return { transport, calls, state, rows, head, doc, remoteEdit, append, updates }
}

const textOf = (element: Y.XmlElement) =>
  element
    .toArray()
    .map((child: unknown) => (child instanceof Y.XmlText ? String(child.toJSON()) : ""))
    .join("")

const paragraphs = (ydoc: Y.Doc) =>
  ydoc
    .getXmlFragment(DOCUMENT_FRAGMENT)
    .toArray()
    .slice(1)
    .map((node) => (node instanceof Y.XmlElement ? textOf(node) : ""))
    .filter((text) => text !== "")

const typeParagraph = (ydoc: Y.Doc, text: string) => {
  const paragraph = new Y.XmlElement("paragraph")
  paragraph.insert(0, [new Y.XmlText(text)])
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  fragment.insert(fragment.length, [paragraph])
}

const typeInto = (ydoc: Y.Doc, text: string) => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const last = fragment.get(fragment.length - 1)
  const textNode = last instanceof Y.XmlElement ? last.get(0) : null
  if (!(textNode instanceof Y.XmlText)) throw new Error("No paragraph to type into")
  textNode.insert(textNode.length, text)
}

const titleText = (ydoc: Y.Doc) => {
  const title = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  return title instanceof Y.XmlElement ? textOf(title) : null
}

// Only items without missing dependencies show up when an update is applied
// alone, so this suits edits that don't hang off earlier content (drawings).
const metaOfUpdate = (update: string) => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(update))
  return ydoc.getMap(META_MAP).toJSON()
}

const seeded = () => createServer([titledContentUpdate("Boxing plan")])

const stamped = () => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))
  ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION), true)
  return createServer([Y.encodeStateAsUpdateV2(ydoc)])
}

// The most requests the server ever had open at once.
const trackConcurrency = (server: ReturnType<typeof createServer>) => {
  const seen = { open: 0, most: 0 }
  const track = <T>(request: () => Promise<T>) => {
    seen.open += 1
    seen.most = Math.max(seen.most, seen.open)
    return request().finally(() => {
      seen.open -= 1
    })
  }
  const { append, appendKeepalive } = server.transport
  server.transport.append = (input) => track(() => append(input))
  server.transport.appendKeepalive = (input) => track(() => appendKeepalive(input))
  return seen
}

// Two paragraphs that can't share a batch under a 400-byte budget.
const typeTwoBatches = (ydoc: Y.Doc) => {
  typeParagraph(ydoc, `Jab ${"x".repeat(250)}`)
  typeParagraph(ydoc, `Cross ${"x".repeat(250)}`)
}

const setup = async (
  server = seeded(),
  options: Partial<Parameters<Provider["createHttpContentProvider"]>[0]> = {}
) => {
  const modules = await load()
  const ydoc = new Y.Doc()
  const onError = vi.fn()
  const onDerivedChange = vi.fn()
  const onNewerVersion = vi.fn()
  const onSyncStateChange = vi.fn()
  const provider = modules.createHttpContentProvider({
    ydoc,
    workspace: WORKSPACE,
    owner: OWNER,
    transport: server.transport,
    onError,
    onDerivedChange,
    onNewerVersion,
    onSyncStateChange,
    ...options,
  })
  return {
    ...modules,
    server,
    ydoc,
    provider,
    onError,
    onDerivedChange,
    onNewerVersion,
    onSyncStateChange,
  }
}

const loaded = async (...args: Parameters<typeof setup>) => {
  const context = await setup(...args)
  await context.provider.whenLoaded
  return context
}

const beforeUnload = () => {
  const event = new Event("beforeunload", { cancelable: true })
  browser.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  vi.useFakeTimers()
  browser = new EventTarget()
  const visibility: { visibilityState: DocumentVisibilityState } = {
    visibilityState: "visible",
  }
  page = Object.assign(new EventTarget(), visibility)
  navigatorStub = { onLine: true }
  vi.stubGlobal("window", browser)
  vi.stubGlobal("document", page)
  vi.stubGlobal("navigator", navigatorStub)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("initial load", () => {
  it("applies the stored content without sending it back", async () => {
    const { server, ydoc, provider } = await loaded()

    expect(titleText(ydoc)).toBe("Boxing plan")
    expect(provider.isLoaded()).toBe(true)
    expect(provider.head()).toBe(server.head())

    await vi.advanceTimersByTimeAsync(2000)
    expect(server.calls.append).toEqual([])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("rejects and reports when the server refuses the load", async () => {
    const server = seeded()
    server.state.failure = 404
    const { provider, onError } = await setup(server)

    await expect(provider.whenLoaded).rejects.toBeInstanceOf(TRPCClientError)
    expect(onError).toHaveBeenCalledWith("This document couldn't be opened.")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(server.calls.load).toBe(1)
  })

  it("keeps retrying a load the server failed, reporting it once", async () => {
    const server = seeded()
    server.state.failure = 500
    const { ydoc, provider, onError } = await setup(server, { retryDelayMs: 1000 })
    await settle()
    expect(server.calls.load).toBe(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("This document couldn't be opened.")

    await vi.advanceTimersByTimeAsync(1000)
    expect(server.calls.load).toBe(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(server.calls.load).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(server.calls.load).toBe(3)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(4000)
    await provider.whenLoaded
    expect(provider.isLoaded()).toBe(true)
    expect(titleText(ydoc)).toBe("Boxing plan")
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("loads on reconnect after the first load never reached the server", async () => {
    const server = seeded()
    server.state.failure = "network"
    const { ydoc, provider, isOffline, onError } = await setup(server)
    await settle()
    expect(isOffline()).toBe(true)
    expect(provider.isLoaded()).toBe(false)

    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await provider.whenLoaded

    expect(provider.isLoaded()).toBe(true)
    expect(titleText(ydoc)).toBe("Boxing plan")
    expect(server.calls.load).toBe(2)
    expect(onError).toHaveBeenCalledTimes(1)

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
  })

  it("stops retrying the load once destroyed", async () => {
    const server = seeded()
    server.state.failure = 500
    const { provider } = await setup(server)
    await settle()
    provider.destroy()

    await provider.whenLoaded
    await vi.advanceTimersByTimeAsync(60_000)
    expect(server.calls.load).toBe(1)
    expect(provider.isLoaded()).toBe(false)
  })

  it("holds an edit made before the load and sends it once loaded", async () => {
    let release = () => {}
    const server = seeded()
    const original = server.transport.load
    server.transport.load = (input) =>
      new Promise((resolve) => {
        release = () => resolve(original(input))
      })
    const { ydoc, provider } = await setup(server)

    ydoc.getMap("scratch").set("early", true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(server.calls.append).toEqual([])

    release()
    await provider.whenLoaded
    await vi.advanceTimersByTimeAsync(250)
    expect(server.calls.append).toHaveLength(1)
    expect(server.doc().getMap("scratch").get("early")).toBe(true)
  })
})

describe("schema version stamp", () => {
  it("stamps the first text edit in the same outbound batch", async () => {
    const { server, ydoc } = await loaded()

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(1)
    const [batch] = server.calls.append
    expect(updateSchemaVersion(base64ToBytes(batch.update))).toBe(SCHEMA_VERSION)
    const saved = server.doc()
    expect(paragraphs(saved)).toEqual(["Jab"])
    expect(saved.getMap(META_MAP).get(versionKey(SCHEMA_VERSION))).toBe(true)
  })

  it("stamps the first drawing edit in the same outbound batch", async () => {
    const { server, ydoc } = await loaded()

    const drawing = ensureDrawing(ydoc, "drawing-1")
    applyChanges(
      drawing,
      [
        {
          type: "add",
          shape: {
            id: "box-1",
            z: 1,
            kind: "rect",
            x: 0,
            y: 0,
            w: 100,
            h: 50,
            stroke: "foreground",
            width: 2,
            dashed: false,
            rough: false,
            fill: null,
            label: "",
          },
        },
      ],
      "drawing-editor"
    )
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(1)
    expect(metaOfUpdate(server.calls.append[0].update)).toEqual({
      [versionKey(SCHEMA_VERSION)]: true,
    })
    const saved = server.doc()
    expect(readShapes(saved.getMap<Y.Map<Y.Map<unknown>>>("drawings").get("drawing-1"))).toHaveLength(1)
    expect(saved.getMap(META_MAP).get(versionKey(SCHEMA_VERSION))).toBe(true)
  })

  it("sends the stamp first when the first edit is over the byte budget", async () => {
    const { server, ydoc } = await loaded(seeded(), { maxBatchBytes: 100 })

    typeParagraph(ydoc, "x".repeat(500))
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(2)
    const [first, second] = server.calls.append
    expect(updateSchemaVersion(base64ToBytes(first.update))).toBe(SCHEMA_VERSION)
    expect(updateSchemaVersion(base64ToBytes(second.update))).toBe(0)
    const receiver = new Y.Doc()
    Y.applyUpdateV2(receiver, base64ToBytes(first.update))
    expect(docSchemaVersion(receiver)).toBe(SCHEMA_VERSION)
    expect(paragraphs(server.doc())).toEqual(["x".repeat(500)])
  })

  it("sends the stamp first for a large edit made before the load", async () => {
    let release = () => {}
    const server = seeded()
    const original = server.transport.load
    server.transport.load = (input) =>
      new Promise((resolve) => {
        release = () => resolve(original(input))
      })
    const { ydoc, provider } = await setup(server, { maxBatchBytes: 100 })

    ydoc.getMap("scratch").set("early", "x".repeat(500))
    release()
    await provider.whenLoaded
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(2)
    expect(updateSchemaVersion(base64ToBytes(server.calls.append[0].update))).toBe(
      SCHEMA_VERSION
    )
    const receiver = new Y.Doc()
    Y.applyUpdateV2(receiver, base64ToBytes(server.calls.append[0].update))
    expect(docSchemaVersion(receiver)).toBe(SCHEMA_VERSION)
    expect(server.doc().getMap("scratch").get("early")).toBe("x".repeat(500))
  })

  it("stamps only once", async () => {
    const { server, ydoc } = await loaded()

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    typeInto(ydoc, " cross")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(2)
    expect(updateSchemaVersion(base64ToBytes(server.calls.append[1].update))).toBe(0)
    expect(paragraphs(server.doc())).toEqual(["Jab cross"])
  })

  it("restamps a body last written by an older version on its first edit", async () => {
    const older = new Y.Doc()
    Y.applyUpdateV2(older, titledContentUpdate("Boxing plan"))
    older.getMap(META_MAP).set(versionKey(SCHEMA_VERSION - 1), true)
    const { server, ydoc } = await loaded(createServer([Y.encodeStateAsUpdateV2(older)]))

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(updateSchemaVersion(base64ToBytes(server.calls.append[0].update))).toBe(
      SCHEMA_VERSION
    )
    expect(docSchemaVersion(server.doc())).toBe(SCHEMA_VERSION)
  })

  it("leaves a document that already carries the stamp alone", async () => {
    const { server, ydoc } = await loaded(stamped())

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(1)
    expect(updateSchemaVersion(base64ToBytes(server.calls.append[0].update))).toBe(0)
  })
})

describe("batching", () => {
  it("coalesces rapid keystrokes into one batch after the debounce", async () => {
    const { server, ydoc } = await loaded(stamped())

    typeParagraph(ydoc, "")
    for (const letter of "Jab") {
      typeInto(ydoc, letter)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(server.calls.append).toEqual([])

    await vi.advanceTimersByTimeAsync(150)
    expect(server.calls.append).toHaveLength(1)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
  })

  it("flushes continuous typing at the max wait", async () => {
    const { server, ydoc } = await loaded(stamped())

    typeParagraph(ydoc, "")
    for (let i = 0; i < 5; i++) {
      typeInto(ydoc, "a")
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(server.calls.append).toHaveLength(1)

    for (let i = 0; i < 5; i++) {
      typeInto(ydoc, "b")
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(server.calls.append).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(250)
    expect(server.calls.append).toHaveLength(2)
    expect(paragraphs(server.doc())).toEqual(["aaaaabbbbb"])
  })

  it("gives every batch its own UUID v7 id", async () => {
    const { server, ydoc } = await loaded()

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    typeInto(ydoc, "!")
    await vi.advanceTimersByTimeAsync(250)

    const ids = server.calls.append.map((call) => call.id)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    }
  })

  it("buffers edits made during a send and sends them right after", async () => {
    const server = seeded()
    const original = server.transport.append
    const releases: Array<() => void> = []
    server.transport.append = (input) =>
      new Promise((resolve, reject) => {
        releases.push(() => original(input).then(resolve, reject))
      })
    const { ydoc, provider } = await loaded(server)

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    expect(releases).toHaveLength(1)

    typeInto(ydoc, " cross")
    await vi.advanceTimersByTimeAsync(2000)
    expect(releases).toHaveLength(1)

    releases[0]()
    await settle()
    expect(releases).toHaveLength(2)
    releases[1]()
    await settle()

    expect(paragraphs(server.doc())).toEqual(["Jab cross"])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("moves the head forward and reports saved state", async () => {
    const { server, ydoc, provider, onSyncStateChange } = await loaded()

    typeParagraph(ydoc, "Jab")
    expect(onSyncStateChange).toHaveBeenLastCalledWith({ unsaved: true })
    await vi.advanceTimersByTimeAsync(250)

    expect(provider.head()).toBe(server.head())
    expect(onSyncStateChange).toHaveBeenLastCalledWith({ unsaved: false })
    expect(onSyncStateChange).toHaveBeenCalledTimes(2)
  })
})

describe("derived changes", () => {
  it("reports what the server derived when it changed", async () => {
    const server = seeded()
    server.state.derivedChanged = true
    const { ydoc, onDerivedChange } = await loaded(server)

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(onDerivedChange).toHaveBeenCalledTimes(1)
    const [change] = onDerivedChange.mock.calls[0] as [{ derived: { title: string } | null }]
    expect(change.derived?.title).toBe("Boxing plan")
  })

  it("stays quiet when nothing derived changed", async () => {
    const { ydoc, onDerivedChange } = await loaded()

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(onDerivedChange).not.toHaveBeenCalled()
  })
})

describe("offline", () => {
  it("keeps a failed batch with its id and resends it, then the rest, on reconnect", async () => {
    const { server, ydoc, provider, onError, isOffline } = await loaded()

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(1)
    const failedId = server.calls.append[0].id
    expect(isOffline()).toBe(true)

    typeInto(ydoc, " cross")
    await vi.advanceTimersByTimeAsync(1500)
    expect(server.calls.append).toHaveLength(1)
    expect(provider.hasUnsavedChanges()).toBe(true)
    expect(beforeUnload()).toBe(true)

    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await settle()

    const resent = server.calls.append.slice(1)
    expect(resent[0].id).toBe(failedId)
    expect(resent.length).toBeGreaterThanOrEqual(2)
    expect(server.calls.diff.length).toBeGreaterThan(0)
    expect(paragraphs(server.doc())).toEqual(["Jab cross"])
    expect(provider.hasUnsavedChanges()).toBe(false)
    expect(isOffline()).toBe(false)
    expect(beforeUnload()).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it("retries on its own with a growing delay while the server stays unreachable", async () => {
    const { server, ydoc } = await loaded(seeded(), { retryDelayMs: 1000 })

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    expect(server.calls.append).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(server.calls.append).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(server.calls.append).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(server.calls.append).toHaveLength(3)
    expect(new Set(server.calls.append.map((call) => call.id)).size).toBe(1)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(4000)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
  })

  it("reports a rejected save once, keeps it and stops sending past it", async () => {
    const { server, ydoc, provider, onError } = await loaded()

    server.state.failure = 400
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    typeInto(ydoc, " cross")
    await vi.advanceTimersByTimeAsync(250)
    typeInto(ydoc, " hook")
    await vi.advanceTimersByTimeAsync(60_000)
    browser.dispatchEvent(new Event("focus"))
    browser.dispatchEvent(new Event("online"))
    await settle()

    const saveErrors = onError.mock.calls.filter(
      ([message]) => message === "Changes couldn't be saved."
    )
    expect(saveErrors).toHaveLength(1)
    expect(server.calls.append).toHaveLength(1)
    expect(provider.hasUnsavedChanges()).toBe(true)
    expect(beforeUnload()).toBe(true)
    expect(paragraphs(server.doc())).toEqual([])
  })

  it("hands off nothing behind a rejected batch when destroyed", async () => {
    const { server, ydoc, provider, onError, hasParkedContent } = await loaded()

    server.state.failure = 400
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    expect(server.calls.append).toHaveLength(1)

    server.state.failure = null
    typeInto(ydoc, " cross")
    browser.dispatchEvent(new Event("pagehide"))
    provider.destroy()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(server.calls.append).toHaveLength(1)
    expect(server.calls.keepalive).toEqual([])
    expect(hasParkedContent()).toBe(false)
    expect(paragraphs(server.doc())).toEqual([])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("retries a save the server failed, with a growing delay, reporting it once", async () => {
    const { server, ydoc, provider, onError, isOffline } = await loaded(seeded(), {
      retryDelayMs: 1000,
    })

    server.state.failure = 503
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    const saveErrors = () =>
      onError.mock.calls.filter(([message]) => message === "Changes couldn't be saved.")
    expect(server.calls.append).toHaveLength(1)
    expect(saveErrors()).toHaveLength(1)
    expect(isOffline()).toBe(false)

    await vi.advanceTimersByTimeAsync(1000)
    expect(server.calls.append).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(server.calls.append).toHaveLength(2)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(1)
    expect(server.calls.append).toHaveLength(3)
    expect(new Set(server.calls.append.map((call) => call.id)).size).toBe(1)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(provider.hasUnsavedChanges()).toBe(false)
    expect(saveErrors()).toHaveLength(1)
  })

  it("splits a burst of edits into batches that stay under the byte budget", async () => {
    const { server, ydoc } = await loaded(seeded(), { maxBatchBytes: 400 })

    for (const word of ["Jab", "Cross", "Hook", "Uppercut", "Slip", "Roll"]) {
      typeParagraph(ydoc, `${word} ${"x".repeat(150)}`)
    }
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append.length).toBeGreaterThan(1)
    for (const call of server.calls.append) {
      expect(base64ToBytes(call.update).byteLength).toBeLessThanOrEqual(400)
    }
    expect(new Set(server.calls.append.map((call) => call.id)).size).toBe(
      server.calls.append.length
    )
    expect(paragraphs(server.doc()).map((text) => text.split(" ")[0])).toEqual([
      "Jab",
      "Cross",
      "Hook",
      "Uppercut",
      "Slip",
      "Roll",
    ])
  })

  it("sends a single update over the byte budget on its own", async () => {
    const { server, ydoc } = await loaded(stamped(), { maxBatchBytes: 100 })

    typeParagraph(ydoc, "x".repeat(500))
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(2)
    expect(paragraphs(server.doc())).toEqual(["x".repeat(500), "Jab"])
  })

  it("doesn't warn on leaving when everything is saved", async () => {
    await loaded()
    expect(beforeUnload()).toBe(false)
  })
})

describe("keepalive", () => {
  it("sends unsent edits when the page is hidden", async () => {
    const { server, ydoc, provider } = await loaded()

    typeParagraph(ydoc, "Jab")
    page.visibilityState = "hidden"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()

    expect(server.calls.keepalive).toHaveLength(1)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(provider.hasUnsavedChanges()).toBe(false)

    await vi.advanceTimersByTimeAsync(2000)
    expect(server.calls.append).toEqual([])
  })

  it("sends unsent edits on pagehide", async () => {
    const { server, ydoc } = await loaded()

    typeParagraph(ydoc, "Jab")
    browser.dispatchEvent(new Event("pagehide"))
    await settle()

    expect(server.calls.keepalive).toHaveLength(1)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
  })

  it("keeps the batch id so a later retry of the same edits is a no-op", async () => {
    const { server, ydoc } = await loaded()

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    const failedId = server.calls.append[0].id

    server.state.failure = null
    browser.dispatchEvent(new Event("pagehide"))
    await settle()
    expect(server.calls.keepalive.map((call) => call.id)).toEqual([failedId])
  })

  it("retries a hidden-page send the server failed once the page is visible again", async () => {
    const { server, ydoc, provider } = await loaded(seeded(), { retryDelayMs: 60_000 })

    typeParagraph(ydoc, "Jab")
    server.state.failure = 503
    page.visibilityState = "hidden"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(server.calls.keepalive).toHaveLength(1)
    expect(provider.hasUnsavedChanges()).toBe(true)

    server.state.failure = null
    page.visibilityState = "visible"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()

    expect(server.calls.append.map((call) => call.id)).toEqual([server.calls.keepalive[0].id])
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("sends stranded edits when the window regains focus", async () => {
    const { server, ydoc, provider } = await loaded(seeded(), { retryDelayMs: 60_000 })

    server.state.failure = 503
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    expect(provider.hasUnsavedChanges()).toBe(true)

    server.state.failure = null
    browser.dispatchEvent(new Event("focus"))
    await settle()

    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("sends hidden-page batches one after another, oldest first", async () => {
    const server = seeded()
    const seen = trackConcurrency(server)
    const { ydoc, provider } = await loaded(server, { maxBatchBytes: 400 })

    typeTwoBatches(ydoc)
    browser.dispatchEvent(new Event("pagehide"))
    await settle()

    expect(server.calls.keepalive).toHaveLength(2)
    expect(seen.most).toBe(1)
    expect(paragraphs(server.doc()).map((text) => text.split(" ")[0])).toEqual(["Jab", "Cross"])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("sends nothing behind a hidden-page batch the server rejects", async () => {
    const { server, ydoc, onError } = await loaded(seeded(), { maxBatchBytes: 400 })

    typeTwoBatches(ydoc)
    server.state.failure = 400
    browser.dispatchEvent(new Event("pagehide"))
    await settle()
    server.state.failure = null
    browser.dispatchEvent(new Event("pagehide"))
    page.dispatchEvent(new Event("visibilitychange"))
    browser.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(60_000)

    expect(server.calls.keepalive).toHaveLength(1)
    expect(server.calls.append).toEqual([])
    expect(paragraphs(server.doc())).toEqual([])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("leaves a foreground send to carry on while hidden and never repeats a keepalive on destroy", async () => {
    const server = seeded()
    const { append, appendKeepalive } = server.transport
    const sent: Array<{ via: "append" | "keepalive"; id: string }> = []
    let failForeground: (error: Error) => void = () => {}
    let releaseKeepalive = () => {}
    server.transport.append = (input) => {
      sent.push({ via: "append", id: input.id })
      return new Promise((_resolve, reject) => {
        failForeground = reject
      }).then(() => append(input))
    }
    server.transport.appendKeepalive = (input) => {
      sent.push({ via: "keepalive", id: input.id })
      if (sent.some((each) => each.via === "keepalive" && each.id !== input.id)) {
        return appendKeepalive(input)
      }
      return new Promise<void>((resolve) => {
        releaseKeepalive = resolve
      }).then(() => appendKeepalive(input))
    }
    const { ydoc, provider, hasParkedContent, onError } = await loaded(server, {
      maxBatchBytes: 400,
    })

    typeTwoBatches(ydoc)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent.map((each) => each.via)).toEqual(["append"])
    const [first] = sent

    page.visibilityState = "hidden"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(sent).toEqual([first])

    browser.dispatchEvent(new Event("pagehide"))
    provider.destroy()
    await settle()
    expect(sent).toEqual([first, { via: "keepalive", id: first.id }])
    expect(hasParkedContent()).toBe(true)

    failForeground(new TypeError("Failed to fetch"))
    releaseKeepalive()
    await settle()

    expect(sent.filter((each) => each.id === first.id)).toHaveLength(2)
    expect(sent.map((each) => each.via)).toEqual(["append", "keepalive", "keepalive"])
    expect(paragraphs(server.doc()).map((text) => text.split(" ")[0])).toEqual(["Jab", "Cross"])
    expect(hasParkedContent()).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it("sends a batch again after destroy when the keepalive already out for it fails", async () => {
    const server = seeded()
    const { append, appendKeepalive } = server.transport
    let releaseKeepalive = () => {}
    server.transport.append = (input) => new Promise<void>(() => {}).then(() => append(input))
    server.transport.appendKeepalive = (input) =>
      new Promise<void>((resolve) => {
        releaseKeepalive = resolve
      }).then(() => appendKeepalive(input))
    const { ydoc, provider, hasParkedContent } = await loaded(server)

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    browser.dispatchEvent(new Event("pagehide"))
    provider.destroy()
    server.state.failure = 503
    releaseKeepalive()
    await settle()
    expect(server.calls.keepalive).toHaveLength(1)
    expect(hasParkedContent()).toBe(true)

    server.state.failure = null
    server.transport.append = append
    await vi.advanceTimersByTimeAsync(5000)

    expect(server.calls.append.map((call) => call.id)).toEqual([server.calls.keepalive[0].id])
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(hasParkedContent()).toBe(false)
  })

  it("waits on a keepalive still out instead of sending its batch again when the page comes back", async () => {
    const server = seeded()
    const { appendKeepalive } = server.transport
    let releaseKeepalive = () => {}
    server.transport.appendKeepalive = (input) =>
      new Promise<void>((resolve) => {
        releaseKeepalive = resolve
      }).then(() => appendKeepalive(input))
    const { ydoc, provider } = await loaded(server)

    typeParagraph(ydoc, "Jab")
    browser.dispatchEvent(new Event("pagehide"))
    await settle()
    expect(server.calls.keepalive).toHaveLength(0)

    page.visibilityState = "visible"
    page.dispatchEvent(new Event("visibilitychange"))
    browser.dispatchEvent(new Event("focus"))
    await settle()
    expect(server.calls.append).toEqual([])

    releaseKeepalive()
    await settle()

    expect(server.calls.keepalive).toHaveLength(1)
    expect(server.calls.append).toEqual([])
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(provider.hasUnsavedChanges()).toBe(false)
  })

  it("sends nothing when there is nothing to send", async () => {
    const { server } = await loaded()
    browser.dispatchEvent(new Event("pagehide"))
    await settle()
    expect(server.calls.keepalive).toEqual([])
  })
})

describe("createDataClientTransport keepalive", () => {
  const appendResult = {
    head: "h",
    previousHead: "g",
    inserted: true,
    derived: null,
    derivedChanged: false,
  }

  const transportWith = async (response: Response) => {
    const modules = await load()
    const { dataClient } = await import("@/trpc/data-client")
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(response))
    return {
      ...modules,
      transport: modules.createDataClientTransport(dataClient, "http://test", fetchImpl),
      fetchImpl,
    }
  }

  const input = (update: string): AppendContentInput => ({
    workspace: WORKSPACE,
    id: "batch-1",
    owner: OWNER,
    update,
  })

  it("posts an unbatched tRPC request with keepalive", async () => {
    const { transport, fetchImpl } = await transportWith(
      Response.json({ result: { data: appendResult } })
    )

    await expect(transport.appendKeepalive(input("AAAA"))).resolves.toEqual(appendResult)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe("http://test/api/data/content.append")
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "content-type": "application/json" },
    })
    expect(init?.body).toBe(JSON.stringify(input("AAAA")))
  })

  it("drops keepalive for a body over 60 KiB instead of failing", async () => {
    const { transport, fetchImpl } = await transportWith(
      Response.json({ result: { data: appendResult } })
    )

    await transport.appendKeepalive(input("A".repeat(61 * 1024)))
    expect(fetchImpl.mock.calls[0][1]?.keepalive).toBe(false)
  })

  it("fails with the status of a reply that isn't ok", async () => {
    const { transport, KeepaliveAppendError, isRejectedRequest } = await transportWith(
      Response.json({ error: { message: "No" } }, { status: 503 })
    )

    const error: unknown = await transport.appendKeepalive(input("AAAA")).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(KeepaliveAppendError)
    expect(error).toMatchObject({ status: 503 })
    expect(isRejectedRequest(error)).toBe(false)
  })

  it("fails without a status for a reply it can't read", async () => {
    const { transport: garbled } = await transportWith(new Response("<html>"))
    await expect(garbled.appendKeepalive(input("AAAA"))).rejects.toMatchObject({ status: null })

    const { transport: shapeless } = await transportWith(
      Response.json({ result: { data: { head: "h" } } })
    )
    await expect(shapeless.appendKeepalive(input("AAAA"))).rejects.toMatchObject({
      status: null,
    })
  })
})

describe("isRejectedRequest", () => {
  it("only treats a request the server will never accept as rejected", async () => {
    const { isRejectedRequest, KeepaliveAppendError } = await load()

    for (const status of [400, 403, 404, 413, 422]) {
      expect(isRejectedRequest(failureFor(status))).toBe(true)
      expect(isRejectedRequest(new KeepaliveAppendError(status))).toBe(true)
    }
    for (const status of [401, 408, 429, 500, 502, 503]) {
      expect(isRejectedRequest(failureFor(status))).toBe(false)
      expect(isRejectedRequest(new KeepaliveAppendError(status))).toBe(false)
    }
    expect(isRejectedRequest(new KeepaliveAppendError(null))).toBe(false)
    expect(isRejectedRequest(failureFor("network"))).toBe(false)
  })
})

describe("polling", () => {
  it("pulls remote edits every five seconds without echoing them", async () => {
    const { server, ydoc, provider, onDerivedChange } = await loaded()
    const headBefore = provider.head()
    const vectorBefore = bytesToBase64(Y.encodeStateVector(ydoc))

    server.remoteEdit((remote) => typeParagraph(remote, "From phone"))
    await vi.advanceTimersByTimeAsync(4999)
    expect(server.calls.diff).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(server.calls.diff).toHaveLength(1)
    expect(server.calls.diff[0]?.head).toBe(headBefore)
    expect(server.calls.diff[0]?.stateVector).toBe(vectorBefore)
    expect(paragraphs(ydoc)).toEqual(["From phone"])
    expect(provider.head()).toBe(server.head())
    expect(onDerivedChange).toHaveBeenCalledWith({ derived: null })

    await vi.advanceTimersByTimeAsync(2000)
    expect(server.calls.append).toEqual([])
  })

  it("treats an unchanged head as a no-op", async () => {
    const { server, ydoc, onDerivedChange } = await loaded()
    const update = vi.fn()
    ydoc.on("update", update)

    await vi.advanceTimersByTimeAsync(5000)
    expect(server.calls.diff).toHaveLength(1)
    expect(update).not.toHaveBeenCalled()
    expect(onDerivedChange).not.toHaveBeenCalled()
  })

  it("pulls when the window gains focus or the page becomes visible", async () => {
    const { server } = await loaded()

    browser.dispatchEvent(new Event("focus"))
    await settle()
    expect(server.calls.diff).toHaveLength(1)

    page.visibilityState = "hidden"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(server.calls.diff).toHaveLength(1)

    page.visibilityState = "visible"
    page.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(server.calls.diff).toHaveLength(2)
  })

  it("skips polls while hidden or offline", async () => {
    const { server, markOffline } = await loaded()

    page.visibilityState = "hidden"
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.calls.diff).toEqual([])

    page.visibilityState = "visible"
    navigatorStub.onLine = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.calls.diff).toEqual([])

    navigatorStub.onLine = true
    markOffline()
    await vi.advanceTimersByTimeAsync(5000)
    expect(server.calls.diff).toEqual([])
  })

  it("goes quietly offline when a pull can't reach the server", async () => {
    const { server, onError, isOffline } = await loaded()

    server.state.failure = "network"
    await vi.advanceTimersByTimeAsync(5000)
    expect(isOffline()).toBe(true)
    expect(onError).not.toHaveBeenCalled()

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(2000)
    expect(isOffline()).toBe(false)
  })

  it("reports a pull the server failed once, until a pull succeeds again", async () => {
    const { server, onError } = await loaded()

    server.state.failure = 500
    await vi.advanceTimersByTimeAsync(15_000)
    expect(server.calls.diff).toHaveLength(3)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes from other devices couldn't be loaded.")

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(5000)
    server.state.failure = 500
    await vi.advanceTimersByTimeAsync(5000)
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it("still pulls an edit another device made between our load and our append", async () => {
    const { server, ydoc, provider } = await loaded()
    const loadedHead = provider.head()

    server.remoteEdit((remote) => typeParagraph(remote, "From phone"))
    typeParagraph(ydoc, "From laptop")
    await vi.advanceTimersByTimeAsync(250)

    expect(server.calls.append).toHaveLength(1)
    expect(provider.head()).toBe(loadedHead)

    await provider.pullNow()
    expect(paragraphs(ydoc).sort()).toEqual(["From laptop", "From phone"])
    expect(provider.head()).toBe(server.head())
  })

  it("moves the head past its own append when nobody else wrote in between", async () => {
    const { server, ydoc, provider } = await loaded()

    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)

    expect(provider.head()).toBe(server.head())
  })

  it("pulls a server-side rename on demand", async () => {
    const { server, ydoc, provider } = await loaded()

    server.append("rename", buildReplaceTitleUpdate(server.updates(), "Sparring plan"))
    await provider.pullNow()

    expect(titleText(ydoc)).toBe("Sparring plan")
    expect(server.calls.append).toEqual([])
  })
})

describe("schema version gate", () => {
  it("flags a document written by a newer schema", async () => {
    const ydoc = new Y.Doc()
    Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))
    ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    const { provider, onNewerVersion } = await loaded(createServer([Y.encodeStateAsUpdateV2(ydoc)]))

    expect(provider.isNewerVersion()).toBe(true)
    expect(onNewerVersion).toHaveBeenCalledTimes(1)
  })

  it("flags a newer schema that arrives in a pull", async () => {
    const { server, provider, onNewerVersion } = await loaded()
    expect(provider.isNewerVersion()).toBe(false)

    server.remoteEdit((remote) => remote.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true))
    await provider.pullNow()

    expect(provider.isNewerVersion()).toBe(true)
    expect(onNewerVersion).toHaveBeenCalledTimes(1)
  })
})

describe("schema version gate protects a newer body", () => {
  const FUTURE_BLOCK = "future_block"

  const futureBlockIn = (ydoc: Y.Doc) =>
    ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .toArray()
      .some((node) => node instanceof Y.XmlElement && node.nodeName === FUTURE_BLOCK)

  const addFutureBlock = (ydoc: Y.Doc) => {
    ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, [new Y.XmlElement(FUTURE_BLOCK)])
  }

  // What a ProseMirror binding does to a node it can't map to its schema.
  const dropUnknownBlocks = (ydoc: Y.Doc) => {
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.toArray().forEach((node, index) => {
      if (node instanceof Y.XmlElement && node.nodeName === FUTURE_BLOCK) {
        fragment.delete(index, 1)
      }
    })
  }

  it("never sends anything for a body that opens as newer", async () => {
    const source = new Y.Doc()
    Y.applyUpdateV2(source, titledContentUpdate("Boxing plan"))
    addFutureBlock(source)
    const { server, ydoc, provider } = await loaded(
      createServer([Y.encodeStateAsUpdateV2(source)])
    )

    expect(provider.isNewerVersion()).toBe(true)
    expect(futureBlockIn(ydoc)).toBe(true)

    dropUnknownBlocks(ydoc)
    typeParagraph(ydoc, "Typed anyway")
    await vi.advanceTimersByTimeAsync(10_000)
    browser.dispatchEvent(new Event("pagehide"))
    provider.destroy()
    await settle()

    expect(server.calls.append).toEqual([])
    expect(server.calls.keepalive).toEqual([])
    expect(futureBlockIn(server.doc())).toBe(true)
  })

  it("flags a newer pull before it lands and sends nothing after it", async () => {
    const { server, ydoc, provider, onNewerVersion } = await loaded()
    const sawBlockWhenFlagged: boolean[] = []
    onNewerVersion.mockImplementation(() => sawBlockWhenFlagged.push(futureBlockIn(ydoc)))

    server.remoteEdit(addFutureBlock)
    await provider.pullNow()

    expect(sawBlockWhenFlagged).toEqual([false])
    expect(provider.isNewerVersion()).toBe(true)
    expect(futureBlockIn(ydoc)).toBe(true)

    dropUnknownBlocks(ydoc)
    typeParagraph(ydoc, "Typed anyway")
    await vi.advanceTimersByTimeAsync(10_000)
    provider.destroy()
    await settle()

    expect(server.calls.append).toEqual([])
    expect(server.calls.keepalive).toEqual([])
    expect(futureBlockIn(server.doc())).toBe(true)
  })

  it("still saves edits made before the newer body arrived", async () => {
    const { server, ydoc, provider } = await loaded()

    typeParagraph(ydoc, "Jab")
    server.remoteEdit(addFutureBlock)
    await provider.pullNow()
    await vi.advanceTimersByTimeAsync(250)

    expect(provider.isNewerVersion()).toBe(true)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(futureBlockIn(server.doc())).toBe(true)
  })
})

describe("a version-1 client meets file blocks", () => {
  const FIRST_FILE_SCHEMA = 2

  const blockNamesIn = (ydoc: Y.Doc) =>
    ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .toArray()
      .map((node) => (node instanceof Y.XmlElement ? node.nodeName : "text"))

  // What a current client sends with its first image: the stamp rides in the same batch.
  const insertImageAsCurrentClient = (remote: Y.Doc) => {
    remote.getMap(META_MAP).set(versionKey(SCHEMA_VERSION), true)
    const image = new Y.XmlElement("image")
    image.setAttribute("fileId", "0193a8d2-7b6c-7def-8abc-0123456789ab")
    const fragment = remote.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, [image])
  }

  // A version-1 ProseMirror binding has no image node, so it would delete one it saw.
  const stripUnknownNodes = (ydoc: Y.Doc) => {
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.toArray().forEach((node, index) => {
      if (node instanceof Y.XmlElement && ["image", "file"].includes(node.nodeName)) {
        fragment.delete(index, 1)
      }
    })
  }

  it("treats the file-block schema as newer than version 1", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(FIRST_FILE_SCHEMA)
  })

  it("flags the diff before the image lands and never sends a destructive edit", async () => {
    const { server, ydoc, provider, onNewerVersion } = await loaded(seeded(), {
      supportedSchemaVersion: FIRST_FILE_SCHEMA - 1,
    })
    const imageWhenFlagged: boolean[] = []
    onNewerVersion.mockImplementation(() =>
      imageWhenFlagged.push(blockNamesIn(ydoc).includes("image"))
    )

    server.remoteEdit(insertImageAsCurrentClient)
    await provider.pullNow()

    expect(imageWhenFlagged).toEqual([false])
    expect(provider.isNewerVersion()).toBe(true)

    stripUnknownNodes(ydoc)
    typeParagraph(ydoc, "Typed on the old client")
    await vi.advanceTimersByTimeAsync(10_000)
    browser.dispatchEvent(new Event("pagehide"))
    provider.destroy()
    await settle()

    expect(server.calls.append).toEqual([])
    expect(server.calls.keepalive).toEqual([])
    expect(blockNamesIn(server.doc())).toContain("image")
  })
})

describe("destroy", () => {
  it("sends edits still waiting on the debounce", async () => {
    const { server, ydoc, provider } = await loaded()

    typeParagraph(ydoc, "Jab")
    provider.destroy()
    await settle()

    expect(server.calls.keepalive).toHaveLength(1)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
  })

  it("stops listening and polling", async () => {
    const { server, ydoc, provider } = await loaded()
    provider.destroy()

    typeParagraph(ydoc, "Ignored")
    browser.dispatchEvent(new Event("focus"))
    page.dispatchEvent(new Event("visibilitychange"))
    browser.dispatchEvent(new Event("pagehide"))
    browser.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(20_000)

    expect(server.calls.diff).toEqual([])
    expect(server.calls.append).toEqual([])
    expect(server.calls.keepalive).toEqual([])
    expect(beforeUnload()).toBe(false)
  })

  it("holds edits it couldn't send while offline and sends them on reconnect", async () => {
    const { server, ydoc, provider, hasParkedContent } = await loaded()

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    const failedId = server.calls.append[0].id
    provider.destroy()
    await settle()

    expect(hasParkedContent()).toBe(true)
    expect(beforeUnload()).toBe(true)

    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await settle()

    expect(server.calls.append.at(-1)!.id).toBe(failedId)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(hasParkedContent()).toBe(false)
    expect(beforeUnload()).toBe(false)
  })

  it("holds edits whose hand-off the server failed and resends them", async () => {
    const { server, ydoc, provider, hasParkedContent, onError } = await loaded()

    typeParagraph(ydoc, "Jab")
    server.state.failure = 503
    provider.destroy()
    await settle()
    expect(server.calls.keepalive).toHaveLength(1)
    expect(hasParkedContent()).toBe(true)

    await vi.advanceTimersByTimeAsync(5000)
    expect(server.calls.append).toHaveLength(1)
    expect(hasParkedContent()).toBe(true)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(5000)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(hasParkedContent()).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it("drops a held batch the server rejects and reports it", async () => {
    const { server, ydoc, provider, hasParkedContent, onError } = await loaded()

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    provider.destroy()
    await settle()
    expect(hasParkedContent()).toBe(true)

    server.state.failure = 400
    await vi.advanceTimersByTimeAsync(5000)
    expect(hasParkedContent()).toBe(false)
    expect(beforeUnload()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("drops a held batch the server refuses because the member was removed", async () => {
    const { server, ydoc, provider, hasParkedContent, onError } = await loaded()

    server.state.failure = "network"
    typeParagraph(ydoc, "Jab")
    await vi.advanceTimersByTimeAsync(250)
    provider.destroy()
    await settle()
    expect(hasParkedContent()).toBe(true)

    server.state.failure = 403
    await vi.advanceTimersByTimeAsync(5000)
    const sent = server.calls.append.length
    expect(hasParkedContent()).toBe(false)
    expect(beforeUnload()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")

    await vi.advanceTimersByTimeAsync(60_000)
    expect(server.calls.append).toHaveLength(sent)
  })

  it("reports a hand-off the server rejects without holding it", async () => {
    const { server, ydoc, provider, hasParkedContent, onError } = await loaded()

    typeParagraph(ydoc, "Jab")
    server.state.failure = 413
    provider.destroy()
    await settle()

    expect(hasParkedContent()).toBe(false)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("holds edits whose hand-off failed for lack of a connection", async () => {
    const { server, ydoc, provider, hasParkedContent } = await loaded()

    typeParagraph(ydoc, "Jab")
    server.state.failure = "network"
    provider.destroy()
    await settle()
    expect(hasParkedContent()).toBe(true)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(5000)
    expect(paragraphs(server.doc())).toEqual(["Jab"])
    expect(hasParkedContent()).toBe(false)
  })

  it("hands off its batches one after another, oldest first", async () => {
    const server = seeded()
    const seen = trackConcurrency(server)
    const { ydoc, provider, hasParkedContent, onError } = await loaded(server, {
      maxBatchBytes: 400,
    })

    typeTwoBatches(ydoc)
    provider.destroy()
    await settle()

    expect(server.calls.keepalive).toHaveLength(2)
    expect(new Set(server.calls.keepalive.map((call) => call.id)).size).toBe(2)
    expect(seen.most).toBe(1)
    expect(paragraphs(server.doc()).map((text) => text.split(" ")[0])).toEqual(["Jab", "Cross"])
    expect(hasParkedContent()).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it("hands off nothing behind a batch the server rejects", async () => {
    const { server, ydoc, provider, hasParkedContent, onError } = await loaded(seeded(), {
      maxBatchBytes: 400,
    })

    typeTwoBatches(ydoc)
    server.state.failure = 413
    provider.destroy()
    await settle()
    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(60_000)

    expect(server.calls.keepalive).toHaveLength(1)
    expect(server.calls.append).toEqual([])
    expect(paragraphs(server.doc())).toEqual([])
    expect(hasParkedContent()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("resends held batches one after another and drops the rest behind a rejected one", async () => {
    const server = seeded()
    const seen = trackConcurrency(server)
    const { ydoc, provider, hasParkedContent, onError } = await loaded(server, {
      maxBatchBytes: 400,
    })

    server.state.failure = "network"
    typeTwoBatches(ydoc)
    await vi.advanceTimersByTimeAsync(250)
    expect(server.calls.append).toHaveLength(1)
    const firstId = server.calls.append[0].id
    provider.destroy()
    await settle()
    expect(hasParkedContent()).toBe(true)

    server.state.failure = 400
    await vi.advanceTimersByTimeAsync(5000)
    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(60_000)

    expect(server.calls.append.map((call) => call.id)).toEqual([firstId, firstId])
    expect(seen.most).toBe(1)
    expect(paragraphs(server.doc())).toEqual([])
    expect(hasParkedContent()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  // Holds "Jab" for the owner, then reopens it and leaves "Jab …" and "Cross …" behind a
  // keepalive still out for the first of them.
  const reopenBehindHeldKeepalive = async () => {
    const server = seeded()
    const { append, appendKeepalive } = server.transport
    const first = await loaded(server)
    typeParagraph(first.ydoc, "Jab")
    server.state.failure = 503
    first.provider.destroy()
    await settle()
    expect(first.hasParkedContent()).toBe(true)
    server.state.failure = null

    const ydoc = new Y.Doc()
    const onError = vi.fn()
    const provider = first.createHttpContentProvider({
      ydoc,
      workspace: WORKSPACE,
      owner: OWNER,
      transport: server.transport,
      maxBatchBytes: 400,
      onError,
    })
    await provider.whenLoaded
    const requested: string[] = []
    let releaseKeepalive = () => {}
    server.transport.append = (input) => {
      requested.push(input.id)
      return append(input)
    }
    server.transport.appendKeepalive = (input) => {
      requested.push(input.id)
      if (requested.length > 1) return appendKeepalive(input)
      return new Promise<void>((resolve) => {
        releaseKeepalive = resolve
      }).then(() => appendKeepalive(input))
    }

    typeTwoBatches(ydoc)
    browser.dispatchEvent(new Event("pagehide"))
    await settle()
    const [heldId] = requested
    provider.destroy()
    await settle()
    expect(requested).toEqual([heldId])
    expect(first.hasParkedContent()).toBe(true)
    expect(beforeUnload()).toBe(true)

    return {
      server,
      requested,
      heldId,
      onError,
      hasParkedContent: first.hasParkedContent,
      release: (failure: Failure = null) => {
        server.state.failure = failure
        releaseKeepalive()
      },
    }
  }

  const firstWords = (server: ReturnType<typeof createServer>) =>
    paragraphs(server.doc())
      .map((text) => text.split(" ")[0])
      .sort()

  it("never sends a reopened editor's first batch again behind edits already held for it", async () => {
    const { server, requested, heldId, hasParkedContent, release } =
      await reopenBehindHeldKeepalive()

    release()
    await settle()

    expect(requested.filter((id) => id === heldId)).toHaveLength(1)
    expect(new Set(requested).size).toBe(requested.length)
    expect(firstWords(server)).toEqual(["Cross", "Jab", "Jab"])
    expect(hasParkedContent()).toBe(false)
    expect(beforeUnload()).toBe(false)
  })

  it("holds a reopened editor's batches behind the owner's when its keepalive fails", async () => {
    const { server, requested, heldId, hasParkedContent, onError, release } =
      await reopenBehindHeldKeepalive()

    release(503)
    await settle()
    expect(hasParkedContent()).toBe(true)

    server.state.failure = null
    await vi.advanceTimersByTimeAsync(5000)

    expect(requested.filter((id) => id === heldId)).toHaveLength(2)
    expect(firstWords(server)).toEqual(["Cross", "Jab", "Jab"])
    expect(hasParkedContent()).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it("reports a reopened editor's rejected keepalive once and sends nothing behind it", async () => {
    const { server, requested, heldId, hasParkedContent, onError, release } =
      await reopenBehindHeldKeepalive()

    release(400)
    await settle()
    server.state.failure = null
    await vi.advanceTimersByTimeAsync(60_000)

    expect(requested.filter((id) => id === heldId)).toHaveLength(1)
    expect(firstWords(server)).toEqual(["Jab"])
    expect(hasParkedContent()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith("Changes couldn't be saved.")
  })

  it("resends held batches in order once the server is reachable", async () => {
    const server = seeded()
    const seen = trackConcurrency(server)
    const { ydoc, provider, hasParkedContent } = await loaded(server, { maxBatchBytes: 400 })

    server.state.failure = "network"
    typeTwoBatches(ydoc)
    await vi.advanceTimersByTimeAsync(250)
    provider.destroy()
    await settle()

    server.state.failure = null
    browser.dispatchEvent(new Event("online"))
    await settle()

    expect(server.calls.append).toHaveLength(3)
    expect(seen.most).toBe(1)
    expect(paragraphs(server.doc()).map((text) => text.split(" ")[0])).toEqual(["Jab", "Cross"])
    expect(hasParkedContent()).toBe(false)
  })
})

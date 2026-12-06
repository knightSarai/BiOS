import { base64ToBytes, bytesToBase64 } from "@knight-os/data/content"
import { dataRouter, type DataContext, type DataRouter } from "@knight-os/data/router"
import { uuidV7 } from "@knight-os/data/schema"
import { openDataCaller, WORKSPACES } from "@knight-os/data/testing"
import {
  DOCUMENT_FRAGMENT,
  META_MAP,
  SCHEMA_VERSION,
  titledContentUpdate,
  versionKey,
} from "@knight-os/editor-core"
import { createTRPCClient, httpBatchStreamLink } from "@trpc/client"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Y from "yjs"
import {
  createDataClientTransport,
  createHttpContentProvider,
  isRejectedRequest,
  KeepaliveAppendError,
} from "./http-content-provider"

const BASE_URL = "http://localhost:3000"
const workspace = WORKSPACES.mine
const owner = { kind: "document", id: "doc-1" } as const

const opened: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

// Routes each request through the same handler the /api/data route mounts.
const serverFetch =
  (context: DataContext): typeof fetch =>
  async (input, init) =>
    fetchRequestHandler({
      req: new Request(input, init),
      router: dataRouter,
      endpoint: "/api/data",
      createContext: () => context,
    })

const setup = async () => {
  const { handle, context, caller } = await openDataCaller()
  opened.push(handle)
  await caller.documents.create({ workspace, id: owner.id })
  const fetchImpl = vi.fn(serverFetch(context))
  const client = createTRPCClient<DataRouter>({
    links: [httpBatchStreamLink({ url: `${BASE_URL}/api/data`, fetch: fetchImpl })],
  })
  const transport = createDataClientTransport(client, BASE_URL, fetchImpl)
  return { caller, client, transport, fetchImpl }
}

const storedDoc = async (caller: Awaited<ReturnType<typeof setup>>["caller"]) => {
  const loaded = await caller.content.load({ workspace, owner })
  const ydoc = new Y.Doc()
  if (!loaded.unchanged) Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
  return ydoc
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

describe("keepalive append against the data route handler", () => {
  it("is accepted as a plain tRPC POST and stores the update", async () => {
    const { caller, transport, fetchImpl } = await setup()
    const id = uuidV7()

    const result = await transport.appendKeepalive({
      workspace,
      id,
      owner,
      update: bytesToBase64(titledContentUpdate("Boxing plan")),
    })

    expect(fetchImpl).toHaveBeenCalledWith(
      `${BASE_URL}/api/data/content.append`,
      expect.objectContaining({ method: "POST", keepalive: true })
    )
    expect(result).toMatchObject({ inserted: true })
    expect(result.derived).toMatchObject({ title: "Boxing plan" })
    const loaded = await caller.content.load({ workspace, owner })
    expect(result.head).toBe(loaded.head)
  })

  it("treats a resend of the same batch id as already stored", async () => {
    const { transport } = await setup()
    const input = {
      workspace,
      id: uuidV7(),
      owner,
      update: bytesToBase64(titledContentUpdate("Boxing plan")),
    }

    const first = await transport.appendKeepalive(input)
    const second = await transport.appendKeepalive(input)

    expect(second).toMatchObject({ inserted: false, head: first.head })
  })

  it("sends a body past the keepalive cap as an ordinary request", async () => {
    const { caller, transport, fetchImpl } = await setup()
    const ydoc = new Y.Doc()
    Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))
    typeParagraph(ydoc, "x".repeat(70 * 1024))

    const result = await transport.appendKeepalive({
      workspace,
      id: uuidV7(),
      owner,
      update: bytesToBase64(Y.encodeStateAsUpdateV2(ydoc)),
    })

    expect(fetchImpl.mock.calls[0][1]?.keepalive).toBe(false)
    expect(result).toMatchObject({ inserted: true })
    expect(paragraphs(await storedDoc(caller))).toEqual(["x".repeat(70 * 1024)])
  })

  it("fails with a rejected status when the handler refuses the update", async () => {
    const { transport } = await setup()

    const error: unknown = await transport
      .appendKeepalive({ workspace, id: uuidV7(), owner, update: "not base64" })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(KeepaliveAppendError)
    expect(error).toMatchObject({ status: 400 })
    expect(isRejectedRequest(error)).toBe(true)
  })

  it("fails with a rejected status when the owner doesn't exist", async () => {
    const { transport } = await setup()

    await expect(
      transport.appendKeepalive({
        workspace,
        id: uuidV7(),
        owner: { kind: "document", id: "missing" },
        update: bytesToBase64(titledContentUpdate("Boxing plan")),
      })
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe("diff over the data route handler", () => {
  it("is sent as a POST so a large state vector never lands in the URL", async () => {
    const { transport, fetchImpl } = await setup()
    const ydoc = new Y.Doc()
    Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))

    await transport.diff({
      workspace,
      owner,
      stateVector: bytesToBase64(Y.encodeStateVector(ydoc)),
    })

    const [url, init] = fetchImpl.mock.calls[0]
    expect(init?.method).toBe("POST")
    expect(url).toEqual(expect.not.stringContaining("stateVector"))
  })
})

describe("provider over the data route handler", () => {
  it("loads, saves a stamped edit and lets a second editor pull it", async () => {
    const { caller, transport } = await setup()
    await transport.append({
      workspace,
      id: uuidV7(),
      owner,
      update: bytesToBase64(titledContentUpdate("Boxing plan")),
    })

    const mine = new Y.Doc()
    const theirs = new Y.Doc()
    const writer = createHttpContentProvider({ ydoc: mine, workspace, owner, transport })
    const reader = createHttpContentProvider({ ydoc: theirs, workspace, owner, transport })
    await Promise.all([writer.whenLoaded, reader.whenLoaded])

    typeParagraph(mine, "Jab cross")
    await writer.flush()

    const stored = await storedDoc(caller)
    expect(paragraphs(stored)).toEqual(["Jab cross"])
    expect(stored.getMap(META_MAP).get(versionKey(SCHEMA_VERSION))).toBe(true)
    expect(writer.head()).toBe((await caller.content.load({ workspace, owner })).head)

    await reader.pullNow()
    expect(paragraphs(theirs)).toEqual(["Jab cross"])
    expect(reader.head()).toBe(writer.head())

    writer.destroy()
    reader.destroy()
  })
})

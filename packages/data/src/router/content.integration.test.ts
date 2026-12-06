import { afterEach, describe, expect, it } from "vitest"
import * as Y from "yjs"
import {
  DOCUMENT_FRAGMENT,
  META_MAP,
  seedDocument,
  titledContentUpdate,
  versionKey,
} from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64 } from "../content"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { openDataCaller, WORKSPACES } from "../test/data-caller"
import {
  copyOwnerContent,
  renameOwnerContent,
  seedOwnerContent,
} from "../use-cases/content"

const opened: Array<{ close: () => Promise<void> | void }> = []

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  await caller.documents.create({ workspace: WORKSPACES.mine, id: "doc-1" })
  return { handle, caller }
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }
const docOwner: ContentOwner = { kind: "document", id: "doc-1" }

const encode = (update: Uint8Array) => bytesToBase64(update)

const fullUpdate = (ydoc: Y.Doc) => encode(Y.encodeStateAsUpdateV2(ydoc))

const docFrom = (update: string) => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(update))
  return ydoc
}

const titleText = (ydoc: Y.Doc) => {
  const title = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  return title instanceof Y.XmlElement ? title.toString() : null
}

const typeAt = (ydoc: Y.Doc, index: number, value: string) => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const paragraph = new Y.XmlElement("paragraph")
  paragraph.insert(0, [new Y.XmlText(value)])
  fragment.insert(Math.min(index, fragment.length), [paragraph])
}

const richClientDoc = () => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  ydoc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph")
    paragraph.setAttribute("id", "block-1")
    const body = new Y.XmlText()
    body.insert(0, "Three ")
    body.insert(6, "hard", { strong: {} })
    body.insert(10, " rounds")
    const mention = new Y.XmlElement("mention")
    mention.setAttribute("targetKind", "activity")
    mention.setAttribute("targetId", "act-7")
    paragraph.insert(0, [body, mention])
    fragment.delete(1, 1)
    fragment.insert(1, [paragraph])

    const shape = new Y.Map<unknown>()
    shape.set("type", "rectangle")
    shape.set("x", 10)
    ydoc.getMap<Y.Map<unknown>>("drawings").set("drawing-1", shape)
  })
  return ydoc
}

describe("content.append and content.load", () => {
  it("round-trips rich text and drawings in one Y.Doc", async () => {
    const { caller } = await setup()
    const client = richClientDoc()

    const appended = await caller.content.append({
      ...mine,
      id: "batch-1",
      owner: docOwner,
      update: fullUpdate(client),
    })
    expect(appended).toMatchObject({
      inserted: true,
      derived: {
        title: "Boxing plan",
        excerpt: "Three hard rounds",
        mentions: [{ targetKey: "activity:act-7", blockId: "block-1" }],
      },
      derivedChanged: true,
    })
    expect(appended.head).not.toBe("")

    const loaded = await caller.content.load({ ...mine, owner: docOwner })
    expect(loaded.unchanged).toBe(false)
    expect(loaded.head).toBe(appended.head)
    if (loaded.unchanged) throw new Error("expected content")
    const server = docFrom(loaded.update)
    expect(server.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()).toBe(
      client.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()
    )
    expect(server.getMap("drawings").toJSON()).toEqual({
      "drawing-1": { type: "rectangle", x: 10 },
    })
  })

  it("loads an owner with no rows as an empty, applicable update", async () => {
    const { caller } = await setup()
    const loaded = await caller.content.load({ ...mine, owner: docOwner })
    expect(loaded).toMatchObject({ unchanged: false, head: "" })
    if (loaded.unchanged) throw new Error("expected content")
    expect(docFrom(loaded.update).getXmlFragment(DOCUMENT_FRAGMENT).length).toBe(0)
  })

  it("ignores a re-sent batch id", async () => {
    const { caller, handle } = await setup()
    const client = richClientDoc()
    const batch = { ...mine, id: "batch-1", owner: docOwner, update: fullUpdate(client) }

    const first = await caller.content.append(batch)
    typeAt(client, 9, "Later edit")
    const again = await caller.content.append({ ...batch, update: fullUpdate(client) })

    expect(again.inserted).toBe(false)
    expect(again.head).toBe(first.head)
    const rows = await makeRepos(handle.db, WORKSPACES.mine).contentUpdates.listIds(docOwner)
    expect(rows).toEqual(["batch-1"])
  })
})

describe("content.append previousHead", () => {
  it("tells a client its head is stale when another append landed first", async () => {
    const { caller } = await setup()
    const base = richClientDoc()
    const seeded = await caller.content.append({
      ...mine,
      id: "h0",
      owner: docOwner,
      update: fullUpdate(base),
    })
    expect(seeded.previousHead).toBe("")
    const h0 = seeded.head

    const a = docFrom(fullUpdate(base))
    const b = docFrom(fullUpdate(base))
    const bBefore = Y.encodeStateVector(b)
    typeAt(b, 9, "From B")
    await caller.content.append({
      ...mine,
      id: "u1",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(b, bBefore)),
    })

    const aBefore = Y.encodeStateVector(a)
    typeAt(a, 9, "From A")
    const fromA = await caller.content.append({
      ...mine,
      id: "u2",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(a, aBefore)),
    })
    expect(fromA.inserted).toBe(true)
    expect(fromA.previousHead).not.toBe(h0)

    const pulled = await caller.content.diff({
      ...mine,
      owner: docOwner,
      stateVector: encode(Y.encodeStateVector(a)),
      head: h0,
    })
    if (pulled.unchanged) throw new Error("expected the missing remote delta")
    Y.applyUpdateV2(a, base64ToBytes(pulled.update))
    expect(a.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()).toContain("From B")
  })

  it("reports the head it built on when nothing else landed", async () => {
    const { caller } = await setup()
    const client = richClientDoc()
    const first = await caller.content.append({
      ...mine,
      id: "h0",
      owner: docOwner,
      update: fullUpdate(client),
    })
    const before = Y.encodeStateVector(client)
    typeAt(client, 9, "Next")
    const second = await caller.content.append({
      ...mine,
      id: "h1",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(client, before)),
    })
    expect(second.previousHead).toBe(first.head)
  })

  it("refuses content for an owner that doesn't exist", async () => {
    const { caller } = await setup()
    await expect(
      caller.content.append({
        ...mine,
        id: "orphan",
        owner: { kind: "document", id: "missing" },
        update: fullUpdate(richClientDoc()),
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("head short-circuit", () => {
  it("answers unchanged until a new append lands", async () => {
    const { caller } = await setup()
    const client = richClientDoc()
    const { head } = await caller.content.append({
      ...mine,
      id: "batch-1",
      owner: docOwner,
      update: fullUpdate(client),
    })
    const stateVector = encode(Y.encodeStateVector(client))

    expect(await caller.content.load({ ...mine, owner: docOwner, head })).toEqual({
      unchanged: true,
      head,
    })
    expect(
      await caller.content.diff({ ...mine, owner: docOwner, stateVector, head })
    ).toEqual({ unchanged: true, head })

    const other = docFrom(fullUpdate(client))
    const before = Y.encodeStateVector(other)
    typeAt(other, 9, "From another device")
    await caller.content.append({
      ...mine,
      id: "batch-2",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(other, before)),
    })

    const load = await caller.content.load({ ...mine, owner: docOwner, head })
    expect(load.unchanged).toBe(false)
    expect(load.head).not.toBe(head)
    const diff = await caller.content.diff({ ...mine, owner: docOwner, stateVector, head })
    expect(diff).toMatchObject({ unchanged: false, head: load.head })
  })
})

describe("content.diff", () => {
  it("sends only the missing delta, which converges the client", async () => {
    const { caller } = await setup()
    const a = richClientDoc()
    await caller.content.append({ ...mine, id: "a-1", owner: docOwner, update: fullUpdate(a) })

    const b = docFrom(fullUpdate(a))
    const bBefore = Y.encodeStateVector(b)
    typeAt(b, 9, "Edit from B")
    await caller.content.append({
      ...mine,
      id: "b-1",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(b, bBefore)),
    })

    const full = await caller.content.load({ ...mine, owner: docOwner })
    const diff = await caller.content.diff({
      ...mine,
      owner: docOwner,
      stateVector: encode(Y.encodeStateVector(a)),
    })
    if (diff.unchanged || full.unchanged) throw new Error("expected updates")
    expect(base64ToBytes(diff.update).length).toBeLessThan(base64ToBytes(full.update).length)

    Y.applyUpdateV2(a, base64ToBytes(diff.update))
    expect(a.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()).toBe(
      b.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()
    )
    expect(Y.encodeStateVector(a)).toEqual(Y.encodeStateVector(docFrom(full.update)))
  })
})

describe("concurrent edits", () => {
  it("converge to the same text and head in any append order", async () => {
    const base = new Y.Doc()
    Y.applyUpdateV2(base, titledContentUpdate("Shared"))
    const a = docFrom(fullUpdate(base))
    const b = docFrom(fullUpdate(base))
    typeAt(a, 1, "From A")
    typeAt(b, 1, "From B")
    const batches = [
      { id: "seed", update: fullUpdate(base) },
      { id: "a", update: encode(Y.encodeStateAsUpdateV2(a, Y.encodeStateVector(base))) },
      { id: "b", update: encode(Y.encodeStateAsUpdateV2(b, Y.encodeStateVector(base))) },
    ]

    const results = await Promise.all(
      [batches, [...batches].reverse()].map(async (order) => {
        const { caller } = await setup()
        for (const batch of order) {
          await caller.content.append({ ...mine, owner: docOwner, ...batch })
        }
        const loaded = await caller.content.load({ ...mine, owner: docOwner })
        if (loaded.unchanged) throw new Error("expected content")
        return {
          head: loaded.head,
          text: docFrom(loaded.update).getXmlFragment(DOCUMENT_FRAGMENT).toJSON(),
        }
      })
    )

    expect(results[0]).toEqual(results[1])
    expect(results[0]!.text).toContain("From A")
    expect(results[0]!.text).toContain("From B")
  })
})

describe("owner content helpers", () => {
  it("seeds, renames and copies content", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const activity: ContentOwner = { kind: "activity", id: "act-1" }
    const copy: ContentOwner = { kind: "activity", id: "act-2" }

    expect(await seedOwnerContent(repos, activity, "2026-12-05", "Warm up")).toBe(true)
    expect(await seedOwnerContent(repos, activity, "2026-12-05", "Warm up")).toBe(true)
    const seeded = await caller.content.load({ ...mine, owner: activity })
    if (seeded.unchanged) throw new Error("expected content")
    expect(titleText(docFrom(seeded.update))).toBe("<title>2026-12-05</title>")
    expect(docFrom(seeded.update).getXmlFragment(DOCUMENT_FRAGMENT).length).toBe(2)

    expect(await renameOwnerContent(repos, activity, "Sparring")).toBe(true)
    expect(await renameOwnerContent(repos, activity, "Sparring")).toBe(false)
    const renamed = await caller.content.load({ ...mine, owner: activity })
    if (renamed.unchanged) throw new Error("expected content")
    expect(titleText(docFrom(renamed.update))).toBe("<title>Sparring</title>")

    expect(await copyOwnerContent(repos, activity, copy)).toBe(3)
    const copied = await caller.content.load({ ...mine, owner: copy })
    if (copied.unchanged) throw new Error("expected content")
    expect(docFrom(copied.update).getXmlFragment(DOCUMENT_FRAGMENT).toJSON()).toBe(
      docFrom(renamed.update).getXmlFragment(DOCUMENT_FRAGMENT).toJSON()
    )
    expect(copied.head).not.toBe(renamed.head)
    expect(renamed.head).toBe((await caller.content.load({ ...mine, owner: activity })).head)
  })

  it("renames content that has no rows yet", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    expect(await renameOwnerContent(repos, docOwner, "Fresh")).toBe(true)
    const loaded = await caller.content.load({ ...mine, owner: docOwner })
    if (loaded.unchanged) throw new Error("expected content")
    expect(titleText(docFrom(loaded.update))).toBe("<title>Fresh</title>")
  })
})

describe("schema version gate", () => {
  it("stops deriving once an update stamps a newer schema", async () => {
    const { caller } = await setup()
    const client = richClientDoc()
    client.getMap(META_MAP).set(versionKey(1), true)
    const v1 = await caller.content.append({
      ...mine,
      id: "v1",
      owner: docOwner,
      update: fullUpdate(client),
    })
    expect(v1.derived?.title).toBe("Boxing plan")

    const before = Y.encodeStateVector(client)
    client.getMap(META_MAP).set(versionKey(2), true)
    const v2 = await caller.content.append({
      ...mine,
      id: "v2",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(client, before)),
    })
    expect(v2).toMatchObject({ inserted: true, derived: null })
  })
})

describe("invalid input", () => {
  it("rejects bad base64, bad Yjs bytes and a bad state vector", async () => {
    const { caller } = await setup()
    const append = (update: string) =>
      caller.content.append({ ...mine, id: "bad", owner: docOwner, update })

    await expect(append("not base64!")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(append("QUJD=")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(append("")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(append(encode(new Uint8Array([1, 2, 3])))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(
      caller.content.diff({ ...mine, owner: docOwner, stateVector: "%%%" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      caller.content.diff({ ...mine, owner: docOwner, stateVector: "" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      caller.content.diff({ ...mine, owner: docOwner, stateVector: "A".repeat(1024 * 1024 + 4) })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(append("A".repeat(5 * 1024 * 1024 + 4))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(
      // @ts-expect-error goals carry no content
      caller.content.load({ ...mine, owner: { kind: "goal", id: "g" } })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("workspace isolation", () => {
  it("never shows one workspace's content to another", async () => {
    const { caller } = await setup()
    await caller.content.append({
      ...mine,
      id: "mine-1",
      owner: docOwner,
      update: fullUpdate(richClientDoc()),
    })

    const loaded = await caller.content.load({ ...theirs, owner: docOwner })
    expect(loaded).toMatchObject({ unchanged: false, head: "" })
    if (loaded.unchanged) throw new Error("expected content")
    expect(docFrom(loaded.update).getXmlFragment(DOCUMENT_FRAGMENT).length).toBe(0)

    const before = await caller.content.load({ ...mine, owner: docOwner })
    const fresh = new Y.Doc()
    seedDocument(fresh)
    await expect(
      caller.content.append({
        ...theirs,
        id: "theirs-1",
        owner: docOwner,
        update: fullUpdate(fresh),
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await caller.content.load({ ...mine, owner: docOwner })).head).toBe(before.head)
  })
})

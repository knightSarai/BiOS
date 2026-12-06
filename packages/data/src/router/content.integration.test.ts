import { afterEach, describe, expect, it } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import * as Y from "yjs"
import {
  DOCUMENT_FRAGMENT,
  META_MAP,
  SCHEMA_VERSION,
  seedDocument,
  titledContentUpdate,
  versionKey,
} from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64 } from "../content"
import { fileStorageKey } from "../domain/files"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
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
    client.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    const v2 = await caller.content.append({
      ...mine,
      id: "v2",
      owner: docOwner,
      update: encode(Y.encodeStateAsUpdateV2(client, before)),
    })
    expect(v2).toMatchObject({ inserted: true, derived: null })
  })
})

type Caller = Awaited<ReturnType<typeof setup>>["caller"]

const loadedDoc = async (caller: Caller, owner: ContentOwner) => {
  const loaded = await caller.content.load({ ...mine, owner })
  if (loaded.unchanged) throw new Error("expected content")
  return { head: loaded.head, ydoc: docFrom(loaded.update) }
}

const appendEdit = async (
  caller: Caller,
  owner: ContentOwner,
  id: string,
  edit: (ydoc: Y.Doc) => void
) => {
  const { ydoc } = await loadedDoc(caller, owner)
  const before = Y.encodeStateVector(ydoc)
  edit(ydoc)
  return caller.content.append({
    ...mine,
    id,
    owner,
    update: encode(Y.encodeStateAsUpdateV2(ydoc, before)),
  })
}

// A later schema's body: stamped past this version, with an inline node it doesn't know.
const makeNewer = (ydoc: Y.Doc) => {
  ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
  const paragraph = new Y.XmlElement("paragraph")
  const sparkle = new Y.XmlElement("sparkle")
  sparkle.setAttribute("glow", "bright")
  paragraph.insert(0, [new Y.XmlText("Shiny "), sparkle])
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  fragment.insert(fragment.length, [paragraph])
}

const createActivity = async (caller: Caller, id: string, title: string) => {
  const area = await caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })
  await caller.activities.createMany({
    ...mine,
    activities: [{ id, areaId: area.id, title, status: "todo" }],
  })
  return { kind: "activity", id } satisfies ContentOwner
}

const sparkleGlows = (ydoc: Y.Doc) =>
  [
    ...ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === "sparkle"),
  ].map((node) => (node instanceof Y.XmlElement ? node.getAttribute("glow") : null))

describe("renaming a newer body", () => {
  it("refuses to rename a document a newer version wrote and leaves its body alone", async () => {
    const { caller } = await setup()
    await caller.content.append({ ...mine, id: "v1", owner: docOwner, update: fullUpdate(richClientDoc()) })
    await appendEdit(caller, docOwner, "v2", makeNewer)
    const before = await loadedDoc(caller, docOwner)
    const stored = await caller.documents.byId({ ...mine, id: docOwner.id })

    await expect(
      caller.documents.rename({ ...mine, id: docOwner.id, title: "Renamed" })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This item was edited in a newer version of the app and can't be renamed here.",
    })

    const after = await loadedDoc(caller, docOwner)
    expect(after.head).toBe(before.head)
    expect(titleText(after.ydoc)).toBe("<title>Boxing plan</title>")
    expect(sparkleGlows(after.ydoc)).toEqual(["bright"])
    expect(await caller.documents.byId({ ...mine, id: docOwner.id })).toEqual(stored)
  })

  it("refuses to rename an activity a newer version wrote and leaves its body alone", async () => {
    const { caller } = await setup()
    const activity = await createActivity(caller, "act-new", "Sparring")
    await appendEdit(caller, activity, "v2", makeNewer)
    const before = await loadedDoc(caller, activity)

    await expect(
      caller.activities.rename({ ...mine, id: activity.id, title: "Renamed" })
    ).rejects.toMatchObject({ code: "CONFLICT" })

    const after = await loadedDoc(caller, activity)
    expect(after.head).toBe(before.head)
    expect(titleText(after.ydoc)).toBe("<title>Sparring</title>")
    expect(sparkleGlows(after.ydoc)).toEqual(["bright"])
    expect((await caller.activities.byId({ ...mine, id: activity.id }))?.title).toBe("Sparring")
  })
})

describe("appending to a deleted owner", () => {
  it("keeps edits that land after a document is deleted, so undo brings them back", async () => {
    const { caller } = await setup()
    await caller.content.append({ ...mine, id: "v1", owner: docOwner, update: fullUpdate(richClientDoc()) })
    await caller.documents.delete({ ...mine, id: docOwner.id })

    const late = await appendEdit(caller, docOwner, "late", (ydoc) => typeAt(ydoc, 9, "Late edit"))
    expect(late).toMatchObject({ inserted: true, derivedChanged: false })

    await caller.documents.restore({ ...mine, id: docOwner.id })
    const { ydoc } = await loadedDoc(caller, docOwner)
    expect(ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toString()).toContain("Late edit")
  })

  it("keeps edits that land after an activity is deleted, so undo brings them back", async () => {
    const { caller } = await setup()
    const activity = await createActivity(caller, "act-gone", "Sparring")
    await caller.activities.delete({ ...mine, id: activity.id })

    await appendEdit(caller, activity, "late", (ydoc) => typeAt(ydoc, 9, "Late edit"))

    await caller.activities.restore({ ...mine, id: activity.id })
    const { ydoc } = await loadedDoc(caller, activity)
    expect(ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toString()).toContain("Late edit")
  })

  it("still refuses an activity that never existed", async () => {
    const { caller } = await setup()
    await expect(
      caller.content.append({
        ...mine,
        id: "orphan",
        owner: { kind: "activity", id: "missing" },
        update: fullUpdate(richClientDoc()),
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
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

const linkedDoc = (href: string) => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, titledContentUpdate("Links"))
  const paragraph = new Y.XmlElement("paragraph")
  const body = new Y.XmlText()
  body.applyDelta([{ insert: "Read " }, { insert: "this", attributes: { link: { href } } }])
  paragraph.insert(0, [body])
  ydoc.getXmlFragment(DOCUMENT_FRAGMENT).insert(1, [paragraph])
  return ydoc
}

const nestedLinkDoc = (href: string) => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, titledContentUpdate("Nested"))
  const list = new Y.XmlElement("bullet_list")
  const item = new Y.XmlElement("list_item")
  const quote = new Y.XmlElement("blockquote")
  const paragraph = new Y.XmlElement("paragraph")
  const body = new Y.XmlText()
  body.applyDelta([{ insert: "deep", attributes: { link: { href }, strong: {} } }])
  paragraph.insert(0, [body])
  quote.insert(0, [paragraph])
  const lead = new Y.XmlElement("paragraph")
  lead.insert(0, [new Y.XmlText("item")])
  item.insert(0, [lead, quote])
  list.insert(0, [item])
  ydoc.getXmlFragment(DOCUMENT_FRAGMENT).insert(1, [list])
  return ydoc
}

const rowIds = (handle: { db: Parameters<typeof makeRepos>[0] }) =>
  makeRepos(handle.db, WORKSPACES.mine).contentUpdates.listIds(docOwner)

describe("unsafe links", () => {
  const appendDoc = (
    caller: Awaited<ReturnType<typeof setup>>["caller"],
    id: string,
    update: string
  ) => caller.content.append({ ...mine, id, owner: docOwner, update })

  it("rejects a link to an unsafe address and stores nothing", async () => {
    const { caller, handle } = await setup()
    for (const href of ["javascript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)"]) {
      await expect(appendDoc(caller, "bad", fullUpdate(linkedDoc(href)))).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
    }
    expect(await rowIds(handle)).toEqual([])
  })

  it("rejects an unsafe link inside a nested block", async () => {
    const { caller, handle } = await setup()
    await expect(
      appendDoc(caller, "bad", fullUpdate(nestedLinkDoc("javascript:alert(1)")))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await rowIds(handle)).toEqual([])
  })

  it("accepts safe links and derives content as before", async () => {
    const { caller } = await setup()
    const hrefs = ["https://example.com", "mailto:me@example.com", "/notes/1", "#top"]
    for (const [index, href] of hrefs.entries()) {
      const owner: ContentOwner = { kind: "document", id: `doc-${index + 10}` }
      await caller.documents.create({ ...mine, id: owner.id })
      const appended = await caller.content.append({
        ...mine,
        id: `ok-${index}`,
        owner,
        update: fullUpdate(linkedDoc(href)),
      })
      expect(appended).toMatchObject({
        inserted: true,
        derived: { title: "Links", excerpt: "Read this" },
      })
    }
    const nested = await appendDoc(
      caller,
      "nested",
      fullUpdate(nestedLinkDoc("https://example.com"))
    )
    expect(nested).toMatchObject({ inserted: true, derived: { title: "Nested" } })
  })

  it("rejects the link when its text and its formatting arrive in separate appends", async () => {
    const { caller, handle } = await setup()
    const client = new Y.Doc()
    Y.applyUpdateV2(client, titledContentUpdate("Split"))
    const paragraph = new Y.XmlElement("paragraph")
    const body = new Y.XmlText("click me")
    paragraph.insert(0, [body])
    client.getXmlFragment(DOCUMENT_FRAGMENT).insert(1, [paragraph])
    await appendDoc(caller, "text", fullUpdate(client))

    const before = Y.encodeStateVector(client)
    body.format(0, 5, { link: { href: "javascript:alert(1)" } })
    await expect(
      appendDoc(caller, "format", encode(Y.encodeStateAsUpdateV2(client, before)))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await rowIds(handle)).toEqual(["text"])
  })

  it("still saves a harmless edit to a document that already holds an unsafe link", async () => {
    const { caller, handle } = await setup()
    const client = linkedDoc("javascript:alert(1)")
    await makeRepos(handle.db, WORKSPACES.mine).contentUpdates.append({
      id: "legacy",
      ownerKind: docOwner.kind,
      ownerId: docOwner.id,
      update: Y.encodeStateAsUpdateV2(client),
      createdAt: parseUtc(now()),
    })

    const before = Y.encodeStateVector(client)
    typeAt(client, 9, "Later edit")
    const appended = await appendDoc(
      caller,
      "edit",
      encode(Y.encodeStateAsUpdateV2(client, before))
    )
    expect(appended).toMatchObject({ inserted: true, derived: { excerpt: "Read this" } })
    expect(await rowIds(handle)).toEqual(["edit", "legacy"])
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

describe("file_refs write-back", () => {
  const insertReadyFile = async (
    repos: ReturnType<typeof makeRepos>,
    orphaned: boolean,
    status: "ready" | "pending" | "purging" = "ready"
  ) => {
    const id = uuidV7()
    const createdAt = parseUtc(now())
    return repos.files.insert({
      id,
      storageKey: fileStorageKey(WORKSPACES.mine, id),
      filename: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      status,
      width: 640,
      height: 480,
      uploadedByUserId: "user-1",
      orphanedAt: orphaned ? createdAt : null,
      createdAt,
      updatedAt: createdAt,
    })
  }

  const fileBlock = (name: "image" | "file", blockId: string, fileId: string) => {
    const element = new Y.XmlElement(name)
    element.setAttribute("id", blockId)
    element.setAttribute("fileId", fileId)
    element.setAttribute("caption", "")
    return element
  }

  const insertBlocks = (ydoc: Y.Doc, blocks: Y.XmlElement[]) => {
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, blocks)
  }

  const removeBlock = (ydoc: Y.Doc, name: string) => {
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    const index = fragment
      .toArray()
      .findIndex((node) => node instanceof Y.XmlElement && node.nodeName === name)
    fragment.delete(index, 1)
  }

  it("rebuilds document file_refs from image and file blocks", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const image = await insertReadyFile(repos, true)
    const attachment = await insertReadyFile(repos, false)
    await caller.content.append({
      ...mine,
      id: "seed",
      owner: docOwner,
      update: encode(titledContentUpdate("Files")),
    })

    const added = await appendEdit(caller, docOwner, "add", (ydoc) =>
      insertBlocks(ydoc, [
        fileBlock("image", "b-img", image.id),
        fileBlock("file", "b-file", attachment.id),
      ])
    )
    expect(added.derivedChanged).toBe(true)
    expect(added.derived?.fileRefs).toEqual([
      { fileId: image.id, blockId: "b-img" },
      { fileId: attachment.id, blockId: "b-file" },
    ])
    const refs = await repos.fileRefs.listForSource("document:doc-1")
    expect(refs.map(({ fileId, blockId }) => ({ fileId, blockId })).sort((a, b) =>
      a.fileId.localeCompare(b.fileId)
    )).toEqual(
      [
        { fileId: image.id, blockId: "b-img" },
        { fileId: attachment.id, blockId: "b-file" },
      ].sort((a, b) => a.fileId.localeCompare(b.fileId))
    )
    expect((await repos.files.byId(image.id))?.orphanedAt).toBeNull()

    const removed = await appendEdit(caller, docOwner, "remove", (ydoc) =>
      removeBlock(ydoc, "image")
    )
    expect(removed.derivedChanged).toBe(true)
    expect(
      (await repos.fileRefs.listForSource("document:doc-1")).map((row) => row.fileId)
    ).toEqual([attachment.id])

    await appendEdit(caller, docOwner, "remove-all", (ydoc) => removeBlock(ydoc, "file"))
    expect(await repos.fileRefs.listForSource("document:doc-1")).toEqual([])
  })

  it("leaves a file GC is purging out of file_refs while the block stays in the body", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const ready = await insertReadyFile(repos, false)
    const pending = await insertReadyFile(repos, false, "pending")
    const purging = await insertReadyFile(repos, false, "purging")
    const unprepared = uuidV7()
    await caller.content.append({
      ...mine,
      id: "seed",
      owner: docOwner,
      update: encode(titledContentUpdate("Files")),
    })

    const added = await appendEdit(caller, docOwner, "add", (ydoc) =>
      insertBlocks(ydoc, [
        fileBlock("image", "b-ready", ready.id),
        fileBlock("image", "b-pending", pending.id),
        fileBlock("image", "b-purging", purging.id),
        fileBlock("file", "b-unprepared", unprepared),
      ])
    )

    expect(added.derived?.fileRefs.map((ref) => ref.fileId)).toContain(purging.id)
    expect(
      (await repos.fileRefs.listForSource("document:doc-1")).map((row) => row.fileId).sort()
    ).toEqual([ready.id, pending.id, unprepared].sort())
  })

  it("rebuilds activity file_refs and copies them onto a duplicate", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const area = await caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })
    const [activity] = await caller.activities.createMany({
      ...mine,
      activities: [{ id: uuidV7(), areaId: area.id, title: "Sparring", status: "todo" }],
    })
    const owner: ContentOwner = { kind: "activity", id: activity!.id }
    const image = await insertReadyFile(repos, true)

    const added = await appendEdit(caller, owner, "add", (ydoc) =>
      insertBlocks(ydoc, [fileBlock("image", "b-img", image.id)])
    )
    expect(added.derivedChanged).toBe(true)
    expect(await repos.fileRefs.listForSource(`activity:${owner.id}`)).toMatchObject([
      { fileId: image.id, blockId: "b-img" },
    ])
    expect((await repos.files.byId(image.id))?.orphanedAt).toBeNull()

    const copied = await caller.activities.duplicate({ ...mine, id: owner.id })
    expect(await repos.fileRefs.listForSource(`activity:${copied!.id}`)).toMatchObject([
      { fileId: image.id, blockId: "b-img" },
    ])

    await appendEdit(caller, owner, "remove", (ydoc) => removeBlock(ydoc, "image"))
    expect(await repos.fileRefs.listForSource(`activity:${owner.id}`)).toEqual([])
  })

  it("copies document file_refs onto a duplicate", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const attachment = await insertReadyFile(repos, false)
    await caller.content.append({
      ...mine,
      id: "seed",
      owner: docOwner,
      update: encode(titledContentUpdate("Files")),
    })
    await appendEdit(caller, docOwner, "add", (ydoc) =>
      insertBlocks(ydoc, [fileBlock("file", "b-file", attachment.id)])
    )
    const copy = await caller.documents.duplicate({ ...mine, id: "doc-1" })
    expect(await repos.fileRefs.listForSource(`document:${copy!.id}`)).toMatchObject([
      { fileId: attachment.id, blockId: "b-file" },
    ])
  })
})

describe("activities created with a drafted body", () => {
  const insertOrphanedImage = async (repos: ReturnType<typeof makeRepos>) => {
    const id = uuidV7()
    const createdAt = parseUtc(now())
    return repos.files.insert({
      id,
      storageKey: fileStorageKey(WORKSPACES.mine, id),
      filename: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      status: "ready",
      width: 640,
      height: 480,
      uploadedByUserId: "user-1",
      orphanedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    })
  }

  // Built the way the new-activity form builds it: a fresh skeleton whose title paragraph
  // holds whatever was in it when the form was submitted.
  const draftWith = (fileId: string, staleTitle = "") => {
    const ydoc = new Y.Doc()
    seedDocument(ydoc)
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    ydoc.transact(() => {
      const title = fragment.get(0)
      if (staleTitle && title instanceof Y.XmlElement) {
        title.insert(0, [new Y.XmlText(staleTitle)])
      }
      const image = new Y.XmlElement("image")
      image.setAttribute("id", "b-img")
      image.setAttribute("fileId", fileId)
      image.setAttribute("caption", "")
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.setAttribute("id", "b-text")
      const mention = new Y.XmlElement("mention")
      mention.setAttribute("targetKind", "document")
      mention.setAttribute("targetId", "doc-1")
      paragraph.insert(0, [new Y.XmlText("See "), mention])
      fragment.delete(1, 1)
      fragment.insert(1, [image, paragraph])
    })
    return fullUpdate(ydoc)
  }

  const createArea = (caller: Awaited<ReturnType<typeof setup>>["caller"]) =>
    caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })

  const blockNamesOf = (ydoc: Y.Doc) =>
    ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .toArray()
      .map((node) => (node instanceof Y.XmlElement ? node.nodeName : "text"))

  it("stores the body under the activity's own title and derives its files and mentions", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const area = await createArea(caller)
    const image = await insertOrphanedImage(repos)
    const id = uuidV7()

    await caller.activities.createMany({
      ...mine,
      activities: [
        {
          id,
          areaId: area.id,
          title: "Sparring",
          status: "todo",
          content: draftWith(image.id, "Old title"),
        },
      ],
    })

    const owner: ContentOwner = { kind: "activity", id }
    const loaded = await caller.content.load({ ...mine, owner })
    if (loaded.unchanged) throw new Error("expected a body")
    const ydoc = docFrom(loaded.update)
    expect(titleText(ydoc)).toBe("<title>Sparring</title>")
    expect(blockNamesOf(ydoc)).toEqual(["title", "image", "paragraph"])
    expect(ydoc.getMap(META_MAP).get(versionKey(SCHEMA_VERSION))).toBe(true)

    expect(await repos.fileRefs.listForSource(`activity:${id}`)).toMatchObject([
      { fileId: image.id, blockId: "b-img" },
    ])
    expect(await repos.mentions.listForSource(`activity:${id}`)).toMatchObject([
      { targetKey: "document:doc-1", blockId: "b-text" },
    ])
    expect((await repos.files.byId(image.id))?.orphanedAt).toBeNull()
    expect((await caller.activities.byId({ ...mine, id }))?.title).toBe("Sparring")
    // The stored fields already match the body, so loading it rewrites nothing.
    expect((await repos.activities.byId(id))?.derivedFrom).toBe(loaded.head)
  })

  it("gives each repeat of a series the drafted body under its own title", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const area = await createArea(caller)
    const image = await insertOrphanedImage(repos)
    const [parent] = await caller.activities.createMany({
      ...mine,
      activities: [{ id: uuidV7(), areaId: area.id, title: "Practice", status: "todo" }],
    })
    const content = draftWith(image.id)
    const repeats = ["Scales 1", "Scales 2"].map((title) => ({
      id: uuidV7(),
      areaId: area.id,
      title,
      status: "todo" as const,
      content,
    }))

    await caller.activities.addSeries({
      ...mine,
      parentId: parent!.id,
      holder: { areaId: area.id, title: "Scales", status: "todo", content },
      repeats,
    })

    for (const repeat of repeats) {
      const loaded = await caller.content.load({
        ...mine,
        owner: { kind: "activity", id: repeat.id },
      })
      if (loaded.unchanged) throw new Error("expected a body")
      expect(titleText(docFrom(loaded.update))).toBe(`<title>${repeat.title}</title>`)
      expect(await repos.fileRefs.listForSource(`activity:${repeat.id}`)).toMatchObject([
        { fileId: image.id },
      ])
    }
  })

  it("rejects a drafted body with an unsafe link and creates nothing", async () => {
    const { caller, handle } = await setup()
    const repos = makeRepos(handle.db, WORKSPACES.mine)
    const area = await createArea(caller)
    const id = uuidV7()

    await expect(
      caller.activities.createMany({
        ...mine,
        activities: [
          {
            id,
            areaId: area.id,
            title: "Read",
            status: "todo",
            content: fullUpdate(linkedDoc("javascript:alert(1)")),
          },
        ],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await repos.activities.byId(id)).toBeNull()
    expect(await repos.contentUpdates.listIds({ kind: "activity", id })).toEqual([])
  })

  it("rejects a drafted body that isn't a Yjs update", async () => {
    const { caller } = await setup()
    const area = await createArea(caller)
    await expect(
      caller.activities.createMany({
        ...mine,
        activities: [
          { areaId: area.id, title: "Read", status: "todo", content: bytesToBase64(new Uint8Array([1, 2, 3])) },
        ],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as Y from "yjs"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import {
  DOCUMENT_FRAGMENT,
  META_MAP,
  replaceTitleInDoc,
  versionKey,
} from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64, computeContentHead } from "../content"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"
import {
  COMPACTION_MIN_BYTES,
  COMPACTION_MIN_ROWS,
  compactOwnerContent,
  compactWorkspaceContent,
} from "../use-cases/content-compaction"
import { createUseCaseContext } from "../use-cases/context"

const opened: Array<{ close: () => Promise<void> | void }> = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"))
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const eager = { minRowCount: 1, idleMs: 0 }

const docOwner = (id: string): ContentOwner => ({ kind: "document", id })
const activityOwner = (id: string): ContentOwner => ({ kind: "activity", id })

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const ctxFor = (workspaceId: string) =>
    createUseCaseContext({ workspaceId, db: handle.db, withTransaction: handle.withTransaction })
  return {
    caller,
    ctx: ctxFor(WORKSPACES.mine),
    theirCtx: ctxFor(WORKSPACES.theirs),
    repos: makeRepos(handle.db, WORKSPACES.mine),
    theirRepos: makeRepos(handle.db, WORKSPACES.theirs),
  }
}

type World = Awaited<ReturnType<typeof setup>>

const loadDoc = async (
  world: World,
  owner: ContentOwner,
  workspace: { workspace: string } = mine
) => {
  const loaded = await world.caller.content.load({ ...workspace, owner })
  if (loaded.unchanged) throw new Error("expected content")
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
  return { ydoc, head: loaded.head }
}

const snapshot = (ydoc: Y.Doc) => ({
  text: ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toJSON(),
  drawings: ydoc.getMap("drawings").toJSON(),
  meta: ydoc.getMap(META_MAP).toJSON(),
  stateVector: Array.from(Y.encodeStateVector(ydoc)),
})

const titleOf = (ydoc: Y.Doc) => {
  const title = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  return title instanceof Y.XmlElement ? title.toArray().map(String).join("") : null
}

const paragraph = (text: string) => {
  const element = new Y.XmlElement("paragraph")
  element.insert(0, [new Y.XmlText(text)])
  return element
}

const deltaOf = (ydoc: Y.Doc, change: (ydoc: Y.Doc) => void) => {
  const before = Y.encodeStateVector(ydoc)
  ydoc.transact(() => change(ydoc))
  return Y.encodeStateAsUpdateV2(ydoc, before)
}

const appendParagraph = (ydoc: Y.Doc, text: string) =>
  deltaOf(ydoc, (doc) => {
    const fragment = doc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, [paragraph(text)])
  })

const appendThroughCaller = (
  world: World,
  owner: ContentOwner,
  update: Uint8Array,
  workspace: { workspace: string } = mine
) =>
  world.caller.content.append({ ...workspace, id: uuidV7(), owner, update: bytesToBase64(update) })

const later = (seconds: number) =>
  vi.setSystemTime(new Date(addSeconds(parseUtc(now()), seconds)))

const quiet = () => later(120)

// Edits written straight to storage, as sync would land them, without touching derived fields.
const seedRows = async (
  repos: World["repos"],
  owner: ContentOwner,
  updates: readonly Uint8Array[]
) => {
  const createdAt = parseUtc(now())
  return repos.contentUpdates.appendMany(
    updates.map((update) => ({
      id: uuidV7(),
      ownerKind: owner.kind,
      ownerId: owner.id,
      update,
      createdAt,
    }))
  )
}

// A client doc in sync with the owner, then a stream of typed edits plus a drawing and a stamp.
const richEdits = async (world: World, owner: ContentOwner, count: number) => {
  const { ydoc } = await loadDoc(world, owner)
  const updates = Array.from({ length: count }, (_, i) => appendParagraph(ydoc, `Line ${i}`))
  updates.push(
    deltaOf(ydoc, (doc) => {
      const shape = new Y.Map<unknown>()
      shape.set("type", "rectangle")
      shape.set("x", 10)
      doc.getMap<Y.Map<unknown>>("drawings").set("drawing-1", shape)
      doc.getMap(META_MAP).set(versionKey(1), true)
    })
  )
  return updates
}

const rowsOf = (repos: World["repos"], owner: ContentOwner) => repos.contentUpdates.list(owner)

describe("row-count threshold", () => {
  it("collapses an idle document and activity past the default row limit into one row", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: "Practice" })
    await caller.documents.create({ ...mine, id: "doc-1", title: "Scales" })
    await caller.activities.createMany({
      ...mine,
      activities: [{ id: "act-1", areaId: area.id, title: "Etude", status: "todo" }],
    })

    const owners = [docOwner("doc-1"), activityOwner("act-1")]
    const before = new Map<string, ReturnType<typeof snapshot>>()
    for (const owner of owners) {
      await seedRows(repos, owner, await richEdits(world, owner, COMPACTION_MIN_ROWS))
      expect((await rowsOf(repos, owner)).length).toBeGreaterThan(COMPACTION_MIN_ROWS)
      before.set(owner.id, snapshot((await loadDoc(world, owner)).ydoc))
    }

    quiet()
    const sweep = await compactWorkspaceContent(ctx)

    expect(sweep).toMatchObject({ checked: 2, compacted: 2 })
    for (const owner of owners) {
      const rows = await rowsOf(repos, owner)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toMatch(UUID_V7)
      const result = sweep.results.find((r) => r.owner.id === owner.id)
      expect(result).toMatchObject({ compacted: true, newId: rows[0]!.id })
      const after = snapshot((await loadDoc(world, owner)).ydoc)
      expect(after).toEqual(before.get(owner.id))
      expect(after.meta).toEqual({ v1: true })
      expect(after.drawings).toEqual({ "drawing-1": { type: "rectangle", x: 10 } })
      expect(after.text).toContain(`Line ${COMPACTION_MIN_ROWS - 1}`)
    }

    expect(await compactWorkspaceContent(ctx)).toMatchObject({ checked: 0, compacted: 0 })
  })

  it("leaves an owner at or under the row limit alone", async () => {
    const world = await setup()
    await world.caller.documents.create({ ...mine, id: "doc-1", title: "Scales" })
    await seedRows(world.repos, docOwner("doc-1"), await richEdits(world, docOwner("doc-1"), 3))

    expect(await compactWorkspaceContent(world.ctx, { minRowCount: 5 })).toMatchObject({
      checked: 0,
    })
    expect(
      await compactOwnerContent(world.ctx, docOwner("doc-1"), { minRowCount: 5 })
    ).toMatchObject({ compacted: false, reason: "below-threshold" })
    expect(await rowsOf(world.repos, docOwner("doc-1"))).toHaveLength(5)
  })
})

describe("byte-size threshold", () => {
  it("compacts a few heavy rows past the default byte limit", async () => {
    const world = await setup()
    await world.caller.documents.create({ ...mine, id: "doc-1", title: "Thesis" })
    const owner = docOwner("doc-1")
    const { ydoc } = await loadDoc(world, owner)
    const chunk = "x".repeat(COMPACTION_MIN_BYTES / 2 + 1024)
    await seedRows(world.repos, owner, [
      appendParagraph(ydoc, chunk),
      appendParagraph(ydoc, chunk),
    ])
    const before = snapshot((await loadDoc(world, owner)).ydoc)

    quiet()
    const sweep = await compactWorkspaceContent(world.ctx)

    expect(sweep).toMatchObject({ checked: 1, compacted: 1 })
    expect(await rowsOf(world.repos, owner)).toHaveLength(1)
    expect(snapshot((await loadDoc(world, owner)).ydoc)).toEqual(before)
  })

  it("never picks a single row, however large, so it is not merged again and again", async () => {
    const world = await setup()
    const owner = docOwner("doc-1")
    await world.caller.documents.create({ ...mine, id: "doc-1" })
    const ydoc = new Y.Doc()
    await seedRows(world.repos, owner, [
      appendParagraph(ydoc, "x".repeat(COMPACTION_MIN_BYTES + 1024)),
    ])
    const [row] = await rowsOf(world.repos, owner)
    quiet()

    expect(await compactWorkspaceContent(world.ctx)).toMatchObject({ checked: 0, compacted: 0 })
    expect(await compactOwnerContent(world.ctx, owner)).toMatchObject({
      compacted: false,
      reason: "below-threshold",
    })
    expect((await rowsOf(world.repos, owner)).map((r) => r.id)).toEqual([row!.id])
  })
})

describe("idle guard", () => {
  it("waits until the owner has been quiet for the idle window", async () => {
    const world = await setup()
    const owner = docOwner("doc-1")
    await world.caller.documents.create({ ...mine, id: "doc-1", title: "Draft" })
    const { ydoc } = await loadDoc(world, owner)
    for (const line of ["One", "Two", "Three"]) {
      await appendThroughCaller(world, owner, appendParagraph(ydoc, line))
    }
    const options = { minRowCount: 2 }

    vi.setSystemTime(new Date("2026-12-06T09:00:30.000Z"))
    expect(await compactWorkspaceContent(world.ctx, options)).toMatchObject({ checked: 0 })
    expect(await compactOwnerContent(world.ctx, owner, options)).toMatchObject({
      compacted: false,
      reason: "not-idle",
    })
    expect(await rowsOf(world.repos, owner)).toHaveLength(4)

    vi.setSystemTime(new Date("2026-12-06T09:01:01.000Z"))
    expect(await compactWorkspaceContent(world.ctx, options)).toMatchObject({
      checked: 1,
      compacted: 1,
    })
    expect(await rowsOf(world.repos, owner)).toHaveLength(1)
  })
})

describe("deleted owners", () => {
  it("skips a deleted document, a document in a deleted folder and deleted activities", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: "Practice" })
    await caller.folders.create({ ...mine, id: "folder-1", name: "Archive" })
    await caller.documents.create({ ...mine, id: "doc-gone", title: "Gone" })
    await caller.documents.create({ ...mine, id: "doc-in-folder", folderId: "folder-1", title: "Kept" })
    await caller.activities.createMany({
      ...mine,
      activities: [
        { id: "act-gone", areaId: area.id, title: "Gone", status: "todo" },
        { id: "parent", areaId: area.id, title: "Parent", status: "todo" },
        { id: "child", areaId: area.id, parentId: "parent", title: "Child", status: "todo" },
      ],
    })
    const owners = [
      docOwner("doc-gone"),
      docOwner("doc-in-folder"),
      activityOwner("act-gone"),
      activityOwner("child"),
    ]
    const before = new Map<string, { ids: string[]; snap: ReturnType<typeof snapshot> }>()
    for (const owner of owners) {
      await seedRows(repos, owner, await richEdits(world, owner, 3))
      before.set(owner.id, {
        ids: (await rowsOf(repos, owner)).map((r) => r.id),
        snap: snapshot((await loadDoc(world, owner)).ydoc),
      })
    }

    await caller.documents.delete({ ...mine, id: "doc-gone" })
    await caller.folders.delete({ ...mine, id: "folder-1" })
    await caller.activities.delete({ ...mine, id: "act-gone" })
    await caller.activities.delete({ ...mine, id: "parent" })

    const sweep = await compactWorkspaceContent(ctx, eager)
    expect(sweep.compacted).toBe(0)
    expect(sweep.results.map((r) => r.owner.id).sort()).toEqual(
      owners.map((o) => o.id).sort()
    )
    for (const result of sweep.results) {
      expect(result).toMatchObject({ compacted: false, reason: "missing-or-deleted" })
    }
    for (const owner of owners) {
      expect(await compactOwnerContent(ctx, owner, eager)).toMatchObject({
        reason: "missing-or-deleted",
      })
      expect((await rowsOf(repos, owner)).map((r) => r.id)).toEqual(before.get(owner.id)!.ids)
    }

    await caller.documents.restore({ ...mine, id: "doc-gone" })
    await caller.folders.restore({ ...mine, id: "folder-1" })
    await caller.activities.restore({ ...mine, id: "act-gone" })
    await caller.activities.restore({ ...mine, id: "parent" })
    for (const owner of owners) {
      expect(snapshot((await loadDoc(world, owner)).ydoc)).toEqual(before.get(owner.id)!.snap)
    }
  })

  it("skips content whose owner row never existed", async () => {
    const world = await setup()
    await seedRows(world.repos, docOwner("orphan"), await richEdits(world, docOwner("orphan"), 2))

    expect(await compactWorkspaceContent(world.ctx, eager)).toMatchObject({
      checked: 1,
      compacted: 0,
      results: [{ compacted: false, reason: "missing-or-deleted" }],
    })
    expect(await rowsOf(world.repos, docOwner("orphan"))).toHaveLength(3)
  })
})

describe("derived_from", () => {
  it("advances a current marker to the new head without touching updatedAt", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const owner = docOwner("doc-1")
    await caller.documents.create({ ...mine, id: "doc-1", title: "Plan" })
    const { ydoc } = await loadDoc(world, owner)
    await appendThroughCaller(world, owner, appendParagraph(ydoc, "First"))
    await appendThroughCaller(world, owner, appendParagraph(ydoc, "Second"))
    const stored = await repos.documents.byId("doc-1")
    const oldHead = computeContentHead((await rowsOf(repos, owner)).map((r) => r.id))
    expect(stored!.derivedFrom).toBe(oldHead)

    const result = await compactOwnerContent(ctx, owner, eager)

    if (!result.compacted) throw new Error("expected compaction")
    expect(result).toMatchObject({ oldHead, derivedFromAdvanced: true })
    expect(result.newHead).toBe(computeContentHead([result.newId]))
    const compacted = await repos.documents.byId("doc-1")
    expect(compacted).toEqual({ ...stored, derivedFrom: result.newHead })

    const loaded = await loadDoc(world, owner)
    expect(loaded.head).toBe(result.newHead)
    expect(await repos.documents.byId("doc-1")).toEqual(compacted)
  })

  it("leaves a stale marker alone so the next load still repairs the stored fields", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const owner = docOwner("doc-1")
    await caller.documents.create({ ...mine, id: "doc-1", title: "Plan" })
    const { ydoc } = await loadDoc(world, owner)
    await appendThroughCaller(world, owner, appendParagraph(ydoc, "Body"))
    const stored = await repos.documents.byId("doc-1")
    await repos.contentUpdates.append({
      id: uuidV7(),
      ownerKind: "document",
      ownerId: "doc-1",
      update: replaceTitleInDoc(ydoc, "Synced title"),
      createdAt: parseUtc(now()),
    })

    const result = await compactOwnerContent(ctx, owner, eager)

    expect(result).toMatchObject({ compacted: true, derivedFromAdvanced: false })
    expect(await repos.documents.byId("doc-1")).toEqual(stored)

    const loaded = await loadDoc(world, owner)
    expect(titleOf(loaded.ydoc)).toBe("Synced title")
    expect(await repos.documents.byId("doc-1")).toEqual({
      ...stored,
      title: "Synced title",
      derivedFrom: loaded.head,
    })
  })

  it("advances an activity's marker too", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const area = await caller.areas.ensureDefault({ ...mine, workspaceName: "Practice" })
    await caller.activities.createMany({
      ...mine,
      activities: [{ id: "act-1", areaId: area.id, title: "Etude", status: "todo" }],
    })
    const owner = activityOwner("act-1")
    const { ydoc } = await loadDoc(world, owner)
    await appendThroughCaller(world, owner, appendParagraph(ydoc, "Slow first"))
    const stored = await repos.activities.byId("act-1")

    const result = await compactOwnerContent(ctx, owner, eager)

    if (!result.compacted) throw new Error("expected compaction")
    expect(result.derivedFromAdvanced).toBe(true)
    expect(await repos.activities.byId("act-1")).toEqual({
      ...stored,
      derivedFrom: result.newHead,
    })
  })
})

describe("concurrent appends", () => {
  it("loses no edit when compaction runs in the middle of a burst", async () => {
    const world = await setup()
    const { caller, ctx, repos } = world
    const owner = docOwner("doc-1")
    await caller.documents.create({ ...mine, id: "doc-1", title: "Shared" })
    const { ydoc: base } = await loadDoc(world, owner)
    await appendThroughCaller(world, owner, appendParagraph(base, "Base"))
    const baseUpdate = Y.encodeStateAsUpdateV2(base)

    const edits = Array.from({ length: 20 }, (_, i) => {
      const client = new Y.Doc()
      Y.applyUpdateV2(client, baseUpdate)
      return i === 13
        ? replaceTitleInDoc(client, "Renamed mid-burst")
        : appendParagraph(client, `Edit ${i}`)
    })

    const burst = edits.map((update) => () => appendThroughCaller(world, owner, update))
    const settled = await Promise.allSettled([
      ...burst.slice(0, 10).map((run) => run()),
      compactOwnerContent(ctx, owner, eager),
      ...burst.slice(10).map((run) => run()),
    ])

    expect(settled.filter((s) => s.status === "rejected")).toEqual([])
    const compaction = settled[10]
    expect(compaction).toMatchObject({ status: "fulfilled", value: { compacted: true } })

    const { ydoc, head } = await loadDoc(world, owner)
    const text = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()
    for (let i = 0; i < 20; i++) {
      if (i !== 13) expect(text).toContain(`Edit ${i}`)
    }
    expect(text).toContain("Base")
    expect(titleOf(ydoc)).toBe("Renamed mid-burst")
    expect(await repos.documents.byId("doc-1")).toMatchObject({
      title: "Renamed mid-burst",
      derivedFrom: head,
    })
    expect(computeContentHead((await rowsOf(repos, owner)).map((r) => r.id))).toBe(head)

    expect(await compactOwnerContent(ctx, owner, eager)).toMatchObject({ compacted: true })
    const final = await loadDoc(world, owner)
    expect(snapshot(final.ydoc)).toEqual(snapshot(ydoc))
    expect(await rowsOf(repos, owner)).toHaveLength(1)
  })
})

describe("workspace isolation", () => {
  it("never touches another workspace's rows", async () => {
    const world = await setup()
    const { caller, ctx, repos, theirRepos } = world
    const owner = docOwner("doc-1")
    const theirOwner = docOwner("doc-2")
    await caller.documents.create({ ...mine, id: "doc-1", title: "Mine" })
    await caller.documents.create({ ...theirs, id: "doc-2", title: "Theirs" })
    await seedRows(repos, owner, await richEdits(world, owner, 3))
    const { ydoc: theirDoc } = await loadDoc(world, theirOwner, theirs)
    await seedRows(theirRepos, theirOwner, [
      appendParagraph(theirDoc, "Theirs one"),
      appendParagraph(theirDoc, "Theirs two"),
    ])
    const theirIds = (await rowsOf(theirRepos, theirOwner)).map((r) => r.id)
    const theirBefore = snapshot((await loadDoc(world, theirOwner, theirs)).ydoc)

    expect(await compactWorkspaceContent(ctx, eager)).toMatchObject({
      checked: 1,
      compacted: 1,
      results: [{ owner }],
    })

    expect(await rowsOf(repos, owner)).toHaveLength(1)
    expect((await rowsOf(theirRepos, theirOwner)).map((r) => r.id)).toEqual(theirIds)
    expect(snapshot((await loadDoc(world, theirOwner, theirs)).ydoc)).toEqual(theirBefore)
    expect(await compactOwnerContent(ctx, theirOwner, eager)).toMatchObject({
      reason: "missing-or-deleted",
    })
    expect((await rowsOf(theirRepos, theirOwner)).map((r) => r.id)).toEqual(theirIds)

    expect(await compactWorkspaceContent(world.theirCtx, eager)).toMatchObject({
      checked: 1,
      compacted: 1,
      results: [{ owner: theirOwner }],
    })
    expect(await rowsOf(theirRepos, theirOwner)).toHaveLength(1)
    expect(await rowsOf(repos, owner)).toHaveLength(1)
  })
})

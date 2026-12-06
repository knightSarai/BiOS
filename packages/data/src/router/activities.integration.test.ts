import { afterEach, describe, expect, it } from "vitest"
import * as Y from "yjs"
import { now, parseUtc } from "@knight-os/core/datetime"
import { DOCUMENT_FRAGMENT, META_MAP, SCHEMA_VERSION, versionKey } from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64 } from "../content"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { deletionKey, uuidV7 } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

type Caller = Awaited<ReturnType<typeof openDataCaller>>["caller"]
type ActivityInput = Parameters<Caller["activities"]["createMany"]>[0]["activities"][number]

const ownerOf = (id: string): ContentOwner => ({ kind: "activity", id })

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const home = await caller.areas.ensureDefault({ ...mine, workspaceName: "Knight Life" })
  const health = await caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })
  const draft = (areaId: string, title: string, extra: Partial<ActivityInput> = {}) => ({
    id: uuidV7(),
    areaId,
    title,
    status: "todo" as const,
    ...extra,
  })
  const createMany = (activities: ActivityInput[]) =>
    caller.activities.createMany({ ...mine, activities })
  const get = (id: string) => caller.activities.byId({ ...mine, id })
  const keyOf = async (id: string) => (await caller.activities.summary({ ...mine, id }))?.key
  const markDeleted = (kind: "activity" | "goal", id: string) =>
    repos.deletions.mark(deletionKey(kind, id), parseUtc(now()))
  const unmark = (kind: "activity" | "goal", id: string) =>
    repos.deletions.unmark(deletionKey(kind, id))
  return { caller, repos, home, health, draft, createMany, get, keyOf, markDeleted, unmark }
}

const docFrom = (update: string) => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(update))
  return ydoc
}

const loadDoc = async (caller: Caller, id: string) => {
  const loaded = await caller.content.load({ ...mine, owner: ownerOf(id) })
  if (loaded.unchanged) throw new Error("expected content")
  return { ydoc: docFrom(loaded.update), head: loaded.head }
}

const textOf = (node: Y.XmlElement | Y.XmlText): string =>
  node instanceof Y.XmlText
    ? node.toString()
    : node
        .toArray()
        .map((child) => (child instanceof Y.XmlHook ? "" : textOf(child)))
        .join("")

const blocksOf = async (caller: Caller, id: string) =>
  (await loadDoc(caller, id)).ydoc
    .getXmlFragment(DOCUMENT_FRAGMENT)
    .toArray()
    .flatMap((node) => (node instanceof Y.XmlElement ? [`${node.nodeName}:${textOf(node)}`] : []))

const attributesOf = (ydoc: Y.Doc, nodeName: string, attribute: string) =>
  [
    ...ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === nodeName),
  ].flatMap((node) =>
    node instanceof Y.XmlElement ? [String(node.getAttribute(attribute))] : []
  )

const paragraph = (...children: Array<Y.XmlElement | Y.XmlText>) => {
  const element = new Y.XmlElement("paragraph")
  element.insert(0, children)
  return element
}

const inline = (nodeName: string, attributes: Record<string, string>) => {
  const element = new Y.XmlElement(nodeName)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  return element
}

const activityLine = (activityId: string) => paragraph(inline("activity", { activityId }))

// Edits the stored body the way a client does: load, change, append the delta.
const editBody = async (caller: Caller, id: string, edit: (ydoc: Y.Doc) => void) => {
  const { ydoc } = await loadDoc(caller, id)
  const before = Y.encodeStateVector(ydoc)
  ydoc.transact(() => edit(ydoc))
  return caller.content.append({
    ...mine,
    id: uuidV7(),
    owner: ownerOf(id),
    update: bytesToBase64(Y.encodeStateAsUpdateV2(ydoc, before)),
  })
}

const appendBlocks = (blocks: Y.XmlElement[]) => (ydoc: Y.Doc) => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  fragment.insert(fragment.length, blocks)
}

const retitle = (title: string) => (ydoc: Y.Doc) => {
  const element = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  if (!(element instanceof Y.XmlElement)) throw new Error("expected a title")
  element.delete(0, element.length)
  element.insert(0, [new Y.XmlText(title)])
}

describe("numbering (SL7)", () => {
  it("numbers activities per area, in batch order", async () => {
    const { draft, createMany, home, health } = await setup()
    const created = await createMany([
      draft(home.id, "Buy wraps"),
      draft(health.id, "Weigh in"),
      draft(home.id, "Find a gym"),
    ])
    expect(created.map((item) => item.key)).toEqual(["KNI-1", "HLT-1", "KNI-2"])
    const more = await createMany([draft(home.id, "Spar")])
    expect(more[0]?.key).toBe("KNI-3")
  })

  it("never reuses the number of a deleted activity", async () => {
    const { draft, createMany, markDeleted, keyOf, caller, home, health } = await setup()
    const [, second] = await createMany([draft(home.id, "First"), draft(home.id, "Second")])
    await markDeleted("activity", second!.id)
    const [third] = await createMany([draft(home.id, "Third")])
    expect(third?.key).toBe("KNI-3")

    const [moving] = await createMany([draft(health.id, "Moving")])
    await caller.activities.moveToArea({ ...mine, id: moving!.id, areaId: home.id })
    expect(await keyOf(moving!.id)).toBe("KNI-4")
  })

  it("gives an activity a new number when it moves area, and none when it stays", async () => {
    const { draft, createMany, caller, keyOf, home, health } = await setup()
    await createMany([draft(health.id, "First")])
    const [moved] = await createMany([draft(home.id, "Run 5 km")])
    await caller.activities.moveToArea({ ...mine, id: moved!.id, areaId: health.id })
    expect(await caller.activities.summary({ ...mine, id: moved!.id })).toMatchObject({
      key: "HLT-2",
      title: "Run 5 km",
    })
    await caller.activities.moveToArea({ ...mine, id: moved!.id, areaId: health.id })
    expect(await keyOf(moved!.id)).toBe("HLT-2")
    await expect(
      caller.activities.moveToArea({ ...mine, id: moved!.id, areaId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("moves a whole area in number order, after the new area's numbers", async () => {
    const { draft, createMany, caller, keyOf, home, health } = await setup()
    await createMany([draft(health.id, "Already here")])
    const created = await createMany([
      draft(home.id, "One"),
      draft(home.id, "Two"),
      draft(home.id, "Three"),
    ])
    await caller.activities.moveToArea({ ...mine, id: created[0]!.id, areaId: home.id })
    const moved = await caller.activities.moveAllToArea({
      ...mine,
      fromAreaId: home.id,
      toAreaId: health.id,
    })
    expect(moved).toEqual(created.map((item) => item.id))
    expect(await Promise.all(created.map((item) => keyOf(item.id)))).toEqual([
      "HLT-2",
      "HLT-3",
      "HLT-4",
    ])
    expect(await caller.activities.list({ ...mine, areaId: home.id })).toEqual([])
    await expect(
      caller.activities.moveAllToArea({ ...mine, fromAreaId: health.id, toAreaId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("rejects an id that is already used, creating nothing", async () => {
    const { draft, createMany, caller, markDeleted, home } = await setup()
    const first = draft(home.id, "First")
    await createMany([first])
    await markDeleted("activity", first.id)
    await expect(createMany([draft(home.id, "Other"), { ...first }])).rejects.toMatchObject({
      code: "CONFLICT",
    })
    expect(await caller.activities.list(mine)).toEqual([])
  })
})

describe("status", () => {
  it("toggles done and returns to the previous open status", async () => {
    const { draft, createMany, caller, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Spar")])
    const id = created!.id
    await caller.activities.setStatus({ ...mine, id, status: "progress" })
    const done = await caller.activities.toggleDone({ ...mine, id })
    expect(done).toMatchObject({ status: "done", reopenStatus: "progress" })
    expect(done?.completedAt).not.toBeNull()

    const again = await caller.activities.setStatus({ ...mine, id, status: "done" })
    expect(again?.activity.completedAt).toBe(done?.completedAt)
    expect(again?.discarded).toEqual([])

    await caller.activities.toggleDone({ ...mine, id })
    expect(await get(id)).toMatchObject({ status: "progress", completedAt: null })
  })

  it("creates a done activity finished now and reopening to To do", async () => {
    const { draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Done", { status: "done" })])
    const row = await get(created!.id)
    expect(row).toMatchObject({ status: "done", reopenStatus: "todo" })
    expect(row?.completedAt).toBe(row?.createdAt)
  })

  it("counts open activities per area, leaving out generated steps", async () => {
    const { draft, createMany, caller, home, health } = await setup()
    const parent = draft(home.id, "Guitar practice")
    const [done] = await createMany([
      draft(home.id, "Done one"),
      parent,
      draft(home.id, "Scales", { parentId: parent.id }),
      draft(home.id, "Round 1", { parentId: parent.id, generated: "step" }),
      draft(health.id, "Health one", { status: "backlog" }),
      draft(health.id, "Dropped", { status: "canceled" }),
    ])
    await caller.activities.toggleDone({ ...mine, id: done!.id })
    expect(await caller.activities.openCountsByArea(mine)).toEqual({
      [home.id]: 2,
      [health.id]: 1,
    })
    expect(await caller.activities.list({ ...mine, areaId: health.id })).toHaveLength(2)
  })
})

describe("creating activities", () => {
  it("seeds each body with its title and notes, one paragraph per line", async () => {
    const { draft, createMany, caller, get, home } = await setup()
    const [created] = await createMany([
      draft(home.id, "Book a sparring session", {
        notes: "Light technical sparring only.\nPack gloves",
      }),
    ])
    expect(await blocksOf(caller, created!.id)).toEqual([
      "title:Book a sparring session",
      "paragraph:Light technical sparring only.",
      "paragraph:Pack gloves",
    ])
    const { head } = await loadDoc(caller, created!.id)
    expect((await get(created!.id))?.derivedFrom).toBe(head)
  })

  it("validates the area, parent, due date, goal and timer", async () => {
    const { draft, createMany, caller, home } = await setup()
    await expect(createMany([draft("missing", "No area")])).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(createMany([draft(home.id, "Orphan", { parentId: "missing" })])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(createMany([draft(home.id, "Late", { dueDate: "2026-13-40" })])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(createMany([draft(home.id, "Goal", { goalId: "missing" })])).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(
      createMany([draft(home.id, "Timer", { timer: { mode: "down", seconds: 0, sound: "none" } })])
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await caller.activities.list(mine)).toEqual([])
  })

  it("keeps the origin, timer and due date it was created with", async () => {
    const { draft, createMany, get, home } = await setup()
    const [created] = await createMany([
      draft(home.id, "From a note", {
        origin: { kind: "document", documentId: "doc-1", blockId: "b1" },
        timer: { mode: "down", seconds: 90, sound: "bell" },
        dueDate: "2026-12-24",
      }),
    ])
    expect(await get(created!.id)).toMatchObject({
      origin: { kind: "document", documentId: "doc-1", blockId: "b1" },
      timer: { mode: "down", seconds: 90, sound: "bell" },
      dueDate: "2026-12-24",
      goalId: null,
      series: false,
      generated: null,
      fields: {},
    })
  })
})

describe("sub-activities", () => {
  const setupFamily = async () => {
    const context = await setup()
    const { draft, createMany, home } = context
    const parent = draft(home.id, "Boxing session")
    const first = draft(home.id, "Round 1", { parentId: parent.id })
    const second = draft(home.id, "Round 2", { parentId: parent.id })
    await createMany([parent, first, second])
    return { ...context, parent, first, second }
  }

  it("lists sub-activities at every level, in the order they were added, each with its parent", async () => {
    const { caller, draft, createMany, home, parent, first } = await setupFamily()
    await createMany([draft(home.id, "Set 1", { parentId: first.id })])
    const all = await caller.activities.subActivities({ ...mine, parentId: parent.id })
    expect(all.map((row) => [row.title, row.parentId, row.key])).toEqual([
      ["Round 1", parent.id, "KNI-2"],
      ["Round 2", parent.id, "KNI-3"],
      ["Set 1", first.id, "KNI-4"],
    ])
  })

  it("caps how many repeats and how much body one series request carries", async () => {
    const { caller, draft, home, parent } = await setupFamily()
    const holder = draft(home.id, "Scales")
    const repeat = (index: number, content?: string) =>
      draft(home.id, `Scales ${index}`, { generated: "step", ...(content && { content }) })

    await expect(
      caller.activities.addSeries({
        ...mine,
        parentId: parent.id,
        holder,
        repeats: Array.from({ length: 501 }, (_, index) => repeat(index)),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    const fourMegabytes = "A".repeat(4 * 1024 * 1024)
    await expect(
      caller.activities.addSeries({
        ...mine,
        parentId: parent.id,
        holder,
        repeats: [1, 2, 3].map((index) => repeat(index, fourMegabytes)),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await caller.activities.subActivities({ ...mine, parentId: parent.id })).toHaveLength(2)
  })

  it("caps how much body one createMany request carries", async () => {
    const { draft, createMany, home } = await setupFamily()
    const fourMegabytes = "A".repeat(4 * 1024 * 1024)

    await expect(
      createMany([1, 2, 3].map((index) => draft(home.id, `Big ${index}`, { content: fourMegabytes })))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      createMany(Array.from({ length: 501 }, (_, index) => draft(home.id, `Many ${index}`)))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("makes an empty parent the series of repeats", async () => {
    const { caller, draft, createMany, get, repos, home } = await setupFamily()
    const [empty] = await createMany([draft(home.id, "Practice")])
    const holder = draft(home.id, "Scales")
    const step = (title: string, generated: "step" | "gap" = "step") =>
      draft(home.id, title, { generated, notes: "Slow" })
    await caller.activities.addSeries({
      ...mine,
      parentId: empty!.id,
      holder,
      repeats: [step("Scales 1"), step("Rest", "gap"), step("Scales 2")],
    })
    const rows = await repos.activities.children(empty!.id)
    expect(rows.map((row) => [row.title, row.generated])).toEqual([
      ["Scales 1", "step"],
      ["Rest", "gap"],
      ["Scales 2", "step"],
    ])
    expect((await get(empty!.id))?.series).toBe(true)
    expect(await get(holder.id)).toBeNull()
    expect(await blocksOf(caller, rows[0]!.id)).toEqual(["title:Scales 1", "paragraph:Slow"])
    await expect(
      caller.activities.addSeries({
        ...mine,
        parentId: "missing",
        holder,
        repeats: [step("Scales 1")],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("puts repeats under a new holder, which alone carries the notes", async () => {
    const { caller, draft, get, home, parent } = await setupFamily()
    const notes = "Slow, then up to tempo"
    const holder = draft(home.id, "Scales", { notes })
    const repeats = ["Scales 1", "Scales 2"].map((title) =>
      draft(home.id, title, { generated: "step", notes })
    )
    await caller.activities.addSeries({ ...mine, parentId: parent.id, holder, repeats })
    const all = await caller.activities.subActivities({ ...mine, parentId: parent.id })
    expect(all.map((row) => [row.title, row.parentId])).toEqual([
      ["Round 1", parent.id],
      ["Round 2", parent.id],
      ["Scales", parent.id],
      ["Scales 1", holder.id],
      ["Scales 2", holder.id],
    ])
    expect((await get(parent.id))?.series).toBe(false)
    expect((await get(holder.id))?.series).toBe(true)
    expect(await blocksOf(caller, holder.id)).toEqual(["title:Scales", `paragraph:${notes}`])
    for (const repeat of repeats) {
      expect(await blocksOf(caller, repeat.id)).toEqual([`title:${repeat.title}`, "paragraph:"])
    }
  })

  it("rejects a parent that would make a loop or doesn't exist", async () => {
    const { caller, parent, first } = await setupFamily()
    for (const [id, parentId] of [
      [parent.id, first.id],
      [parent.id, parent.id],
      [first.id, "missing"],
    ] as const) {
      await expect(caller.activities.setParent({ ...mine, id, parentId })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
    }
  })

  it("offers every activity outside its own tree as a parent", async () => {
    const { caller, draft, createMany, home, parent, first, second } = await setupFamily()
    const other = draft(home.id, "Run")
    await createMany([other])
    const idsFor = async (id: string) =>
      (await caller.activities.parentCandidates({ ...mine, id })).map((row) => row.id).sort()
    expect(await idsFor(parent.id)).toEqual([other.id])
    expect(await idsFor(first.id)).toEqual([parent.id, second.id, other.id].sort())
    expect((await caller.activities.parentCandidates({ ...mine, id: first.id }))[0]).toMatchObject({
      key: expect.stringMatching(/^KNI-\d+$/),
      status: "todo",
    })
  })

  it("moves and unlinks a sub-activity", async () => {
    const { caller, repos, draft, createMany, get, home, first } = await setupFamily()
    const other = draft(home.id, "Strength")
    await createMany([other])
    await caller.activities.setParent({ ...mine, id: first.id, parentId: other.id })
    expect((await repos.activities.children(other.id)).map((row) => row.id)).toEqual([first.id])
    await caller.activities.setParent({ ...mine, id: first.id, parentId: null })
    expect((await get(first.id))?.parentId).toBeNull()
  })

  it("keeps a duplicated sub-activity under the same parent, after its siblings", async () => {
    const { caller, get, parent, first } = await setupFamily()
    const copy = await caller.activities.duplicate({ ...mine, id: first.id })
    expect((await get(copy!.id))?.parentId).toBe(parent.id)
    expect(
      (await caller.activities.subActivities({ ...mine, parentId: parent.id })).map(
        (child) => child.id
      )
    ).toEqual([first.id, expect.any(String), copy!.id])
  })
})

describe("duplicating an activity", () => {
  const setupWorkout = async () => {
    const context = await setup()
    const { caller, draft, createMany, home } = context
    const set = await caller.activityTypes.create({ ...mine, name: "Set", color: "chart-1" })
    const reps = await caller.activityFields.addToType({
      ...mine,
      typeId: set.id,
      name: "Reps",
      kind: "number",
    })
    const workout = draft(home.id, "Push day", { dueDate: "2026-11-07" })
    const exercise = draft(home.id, "Bench press", {
      parentId: workout.id,
      origin: { kind: "activity", activityId: workout.id, blockId: "b1" },
    })
    const firstSet = draft(home.id, "Set 1", {
      typeId: set.id,
      fields: { [reps.id]: 8 },
      status: "done",
      parentId: exercise.id,
      origin: { kind: "activity", activityId: exercise.id, blockId: "b2" },
    })
    const unrelated = draft(home.id, "Buy wraps")
    const listOnly = draft(home.id, "Set 2", { parentId: exercise.id })
    await createMany([workout, exercise, firstSet, unrelated, listOnly])
    await caller.activities.setTimer({
      ...mine,
      id: workout.id,
      timer: { mode: "up", sound: "bell" },
    })
    const warmUp = new Y.XmlText("Warm up first")
    await editBody(
      caller,
      workout.id,
      appendBlocks([
        paragraph(warmUp),
        paragraph(inline("mention", { targetKind: "activity", targetId: exercise.id })),
        paragraph(inline("mention", { targetKind: "document", targetId: exercise.id })),
        activityLine(exercise.id),
        activityLine(unrelated.id),
      ])
    )
    await editBody(caller, exercise.id, appendBlocks([activityLine(firstSet.id)]))
    return { ...context, workout, exercise, firstSet, listOnly, unrelated, reps }
  }

  it("copies the activity and its whole tree, pointing the copied lines at the copies", async () => {
    const { caller, repos, get, workout, exercise, firstSet, listOnly, unrelated } =
      await setupWorkout()

    const copy = await caller.activities.duplicate({ ...mine, id: workout.id })
    expect(copy?.key).toBe("KNI-6")
    expect(await get(copy!.id)).toMatchObject({
      title: "Push day",
      status: "todo",
      dueDate: null,
      origin: null,
      parentId: null,
      timer: { mode: "up", sound: "bell" },
    })

    const copyBody = await loadDoc(caller, copy!.id)
    expect((await get(copy!.id))?.derivedFrom).toBe(copyBody.head)
    const [exerciseCopyId, unrelatedId] = attributesOf(copyBody.ydoc, "activity", "activityId")
    expect(exerciseCopyId).not.toBe(exercise.id)
    expect(unrelatedId).toBe(unrelated.id)
    expect(attributesOf(copyBody.ydoc, "mention", "targetId")).toEqual([
      exerciseCopyId,
      exercise.id,
    ])
    expect((await blocksOf(caller, copy!.id)).slice(0, 3)).toEqual([
      "title:Push day",
      "paragraph:",
      "paragraph:Warm up first",
    ])

    expect(await get(exerciseCopyId!)).toMatchObject({
      title: "Bench press",
      parentId: copy!.id,
      origin: { kind: "activity", activityId: copy!.id, blockId: "b1" },
    })
    const [setCopyId] = attributesOf((await loadDoc(caller, exerciseCopyId!)).ydoc, "activity", "activityId")
    expect(setCopyId).not.toBe(firstSet.id)
    expect(await get(setCopyId!)).toMatchObject({
      title: "Set 1",
      status: "todo",
      completedAt: null,
      fields: firstSet.fields,
      parentId: exerciseCopyId,
      origin: { kind: "activity", activityId: exerciseCopyId, blockId: "b2" },
    })

    const copiedSets = await repos.activities.children(exerciseCopyId!)
    expect(copiedSets.map((row) => row.title)).toEqual(["Set 1", "Set 2"])
    expect(copiedSets.map((row) => row.id)).not.toContain(listOnly.id)
    expect((await get(unrelated.id))?.parentId).toBeNull()
    expect(await caller.activities.list(mine)).toHaveLength(9)

    const original = await loadDoc(caller, workout.id)
    expect(attributesOf(original.ydoc, "activity", "activityId")).toEqual([
      exercise.id,
      unrelated.id,
    ])
    expect(await get(workout.id)).toMatchObject({ dueDate: "2026-11-07" })
  })

  it("uses the copy ids the client chose", async () => {
    const { caller, get, workout, exercise } = await setupWorkout()
    const copyIds = { [workout.id]: uuidV7(), [exercise.id]: uuidV7() }
    const copy = await caller.activities.duplicate({ ...mine, id: workout.id, copyIds })
    expect(copy?.id).toBe(copyIds[workout.id])
    expect(await get(copyIds[exercise.id]!)).toMatchObject({
      title: "Bench press",
      parentId: copyIds[workout.id],
    })
    const body = await loadDoc(caller, copy!.id)
    expect(attributesOf(body.ydoc, "activity", "activityId")[0]).toBe(copyIds[exercise.id])
    await expect(
      caller.activities.duplicate({ ...mine, id: workout.id, copyIds })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("seeds the copy's body from the title when the source has none", async () => {
    const { caller, repos, unrelated } = await setupWorkout()
    const owner = ownerOf(unrelated.id)
    await repos.contentUpdates.deleteByIds(owner, await repos.contentUpdates.listIds(owner))
    const copy = await caller.activities.duplicate({ ...mine, id: unrelated.id })
    expect(await blocksOf(caller, copy!.id)).toEqual(["title:Buy wraps", "paragraph:"])
  })

  it("returns null for another workspace's activity", async () => {
    const { caller, workout } = await setupWorkout()
    expect(await caller.activities.duplicate({ ...theirs, id: workout.id })).toBeNull()
  })
})

describe("activity summaries", () => {
  it("list field values in the type's order", async () => {
    const { caller, draft, createMany, home } = await setup()
    const set = await caller.activityTypes.create({ ...mine, name: "Set", color: "chart-1" })
    const add = (name: string) =>
      caller.activityFields.addToType({ ...mine, typeId: set.id, name, kind: "number" })
    const reps = await add("Reps")
    const weight = await add("Weight")
    const [created] = await createMany([
      draft(home.id, "Set 1", { typeId: set.id, fields: { [weight.id]: 60, [reps.id]: 8 } }),
    ])
    expect(await caller.activities.summary({ ...mine, id: created!.id })).toMatchObject({
      key: "KNI-1",
      title: "Set 1",
      status: "todo",
      parentId: null,
      typeId: set.id,
      details: "Reps 8 · Weight 60",
    })
    expect(await caller.activities.detail({ ...mine, id: created!.id })).toMatchObject({
      activity: { id: created!.id, fields: { [reps.id]: 8, [weight.id]: 60 } },
      area: { id: home.id, key: "KNI" },
    })
  })
})

describe("activity timers", () => {
  it("rejects invalid timer settings and clears back to the type's", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Spar")])
    await expect(
      caller.activities.setTimer({
        ...mine,
        id: created!.id,
        timer: { mode: "down", seconds: 0, sound: "none" },
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await caller.activities.setTimer({ ...mine, id: created!.id, timer: null })
    expect((await get(created!.id))?.timer).toBeNull()
  })

  it("changes only the sound, keeping a stored countdown", async () => {
    const { caller, draft, createMany, home } = await setup()
    const scales = draft(home.id, "Scales")
    await createMany([scales])
    await caller.activities.setTimer({
      ...mine,
      id: scales.id,
      timer: { mode: "down", seconds: 600, sound: "none" },
    })
    const row = await caller.activities.setSound({ ...mine, id: scales.id, sound: "bell" })
    expect(row?.timer).toEqual({ mode: "down", seconds: 600, sound: "bell" })
  })

  it("gives a parent without a timer a count-up, and leaves a leaf on its type's timer", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const parent = draft(home.id, "Weekly review")
    const inbox = draft(home.id, "Inbox", { parentId: parent.id })
    await createMany([parent, inbox])
    await caller.activities.setSound({ ...mine, id: parent.id, sound: "chime" })
    await caller.activities.setSound({ ...mine, id: inbox.id, sound: "chime" })
    expect((await get(parent.id))?.timer).toEqual({ mode: "up", sound: "chime" })
    expect((await get(inbox.id))?.timer).toBeNull()
  })
})

describe("due dates and goals", () => {
  it("takes a civil due date and clears it", async () => {
    const { caller, draft, createMany, home } = await setup()
    const [created] = await createMany([draft(home.id, "Renew passport")])
    const id = created!.id
    await expect(
      caller.activities.setDueDate({ ...mine, id, dueDate: "next week" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await caller.activities.setDueDate({ ...mine, id, dueDate: "2027-01-15" }))?.dueDate).toBe(
      "2027-01-15"
    )
    expect((await caller.activities.setDueDate({ ...mine, id, dueDate: null }))?.dueDate).toBeNull()
  })

  it("reads a deleted goal as no goal, and brings the link back when the goal is restored", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const goal = await caller.goals.create({ ...mine, title: "Run a marathon" })
    const [created] = await createMany([draft(home.id, "Long run")])
    const id = created!.id
    await expect(
      caller.activities.setGoal({ ...mine, id, goalId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await caller.activities.setGoal({ ...mine, id, goalId: goal.id }))?.goalId).toBe(goal.id)

    await caller.goals.delete({ ...mine, id: goal.id })
    expect((await get(id))?.goalId).toBeNull()
    expect((await caller.activities.list(mine))[0]?.goalId).toBeNull()

    await caller.goals.restore({ ...mine, id: goal.id })
    expect((await get(id))?.goalId).toBe(goal.id)
    expect((await caller.activities.setGoal({ ...mine, id, goalId: null }))?.goalId).toBeNull()
  })
})

describe("title from the body (SL6)", () => {
  it("takes a new title typed into the body, marking it as an edit", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km")])
    const id = created!.id
    const before = await get(id)

    const appended = await editBody(caller, id, retitle("Run 10 km"))
    expect(appended).toMatchObject({ inserted: true, derivedChanged: true })
    const after = await get(id)
    expect(after).toMatchObject({ title: "Run 10 km", derivedFrom: appended.head })
    expect(after!.updatedAt >= before!.updatedAt).toBe(true)

    const unchanged = await editBody(caller, id, appendBlocks([paragraph(new Y.XmlText("Easy"))]))
    expect(unchanged).toMatchObject({ inserted: true, derivedChanged: false })
    expect(await get(id)).toMatchObject({ title: "Run 10 km", derivedFrom: unchanged.head })
  })

  it("keeps the stored title while the body's title is empty", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km")])
    const appended = await editBody(caller, created!.id, retitle(""))
    expect(appended.derivedChanged).toBe(false)
    expect((await get(created!.id))?.title).toBe("Run 5 km")
  })

  it("renames both the title and the body", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km", { notes: "Easy pace" })])
    const id = created!.id
    const renamed = await caller.activities.rename({ ...mine, id, title: "Run 8 km" })
    expect(renamed?.title).toBe("Run 8 km")
    expect(await blocksOf(caller, id)).toEqual(["title:Run 8 km", "paragraph:Easy pace"])
    const { head } = await loadDoc(caller, id)
    expect((await get(id))?.derivedFrom).toBe(head)
    expect(await caller.activities.rename({ ...theirs, id, title: "Nope" })).toBeNull()
  })

  it("repairs a title left behind by content that arrived another way, without counting it as an edit", async () => {
    const { caller, repos, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km")])
    const id = created!.id
    const { ydoc } = await loadDoc(caller, id)
    const before = Y.encodeStateVector(ydoc)
    retitle("Synced title")(ydoc)
    await repos.contentUpdates.append({
      id: uuidV7(),
      ownerKind: "activity",
      ownerId: id,
      update: Y.encodeStateAsUpdateV2(ydoc, before),
      createdAt: parseUtc(now()),
    })
    const stale = await get(id)
    expect(stale?.title).toBe("Run 5 km")

    const loaded = await loadDoc(caller, id)
    expect(await get(id)).toMatchObject({
      title: "Synced title",
      derivedFrom: loaded.head,
      updatedAt: stale!.updatedAt,
    })
  })

  it("repairs on diff too", async () => {
    const { caller, repos, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km")])
    const id = created!.id
    const { ydoc } = await loadDoc(caller, id)
    const stateVector = bytesToBase64(Y.encodeStateVector(ydoc))
    retitle("From diff")(ydoc)
    await repos.contentUpdates.append({
      id: uuidV7(),
      ownerKind: "activity",
      ownerId: id,
      update: Y.encodeStateAsUpdateV2(ydoc, base64ToBytes(stateVector)),
      createdAt: parseUtc(now()),
    })
    const diff = await caller.content.diff({ ...mine, owner: ownerOf(id), stateVector })
    expect(await get(id)).toMatchObject({ title: "From diff", derivedFrom: diff.head })
  })

  it("leaves the title alone once the body is stamped with a newer schema", async () => {
    const { caller, draft, createMany, get, home } = await setup()
    const [created] = await createMany([draft(home.id, "Run 5 km")])
    const id = created!.id
    const appended = await editBody(caller, id, (ydoc) => {
      ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
      retitle("From the future")(ydoc)
    })
    expect(appended).toMatchObject({ inserted: true, derived: null, derivedChanged: false })
    expect((await get(id))?.title).toBe("Run 5 km")
    await loadDoc(caller, id)
    expect((await get(id))?.title).toBe("Run 5 km")
  })
})

describe("deleted activities (DL1)", () => {
  it("hides an activity and everything under it, and brings them all back on Undo", async () => {
    const { caller, repos, draft, createMany, get, markDeleted, unmark, home } = await setup()
    const type = await caller.activityTypes.create({ ...mine, name: "Set", color: "chart-1" })
    const reps = await caller.activityFields.addToType({
      ...mine,
      typeId: type.id,
      name: "Reps",
      kind: "number",
    })
    const parent = draft(home.id, "Workout")
    const child = draft(home.id, "Bench", { parentId: parent.id })
    const grandchild = draft(home.id, "Set 1", {
      parentId: child.id,
      typeId: type.id,
      fields: { [reps.id]: 8 },
    })
    const other = draft(home.id, "Other")
    await createMany([parent, child, grandchild, other])
    expect(await caller.activities.openCountsByArea(mine)).toEqual({ [home.id]: 4 })

    await markDeleted("activity", parent.id)
    for (const id of [parent.id, child.id, grandchild.id]) expect(await get(id)).toBeNull()
    expect((await caller.activities.list(mine)).map((row) => row.id)).toEqual([other.id])
    expect(await repos.activities.children(child.id)).toEqual([])
    expect(await caller.activities.subActivities({ ...mine, parentId: parent.id })).toEqual([])
    expect(await caller.activities.openCountsByArea(mine)).toEqual({ [home.id]: 1 })
    expect(await caller.activityTypes.activityCount({ ...mine, typeId: type.id })).toBe(0)
    expect((await caller.activityFields.usage(mine))[reps.id]?.valueCount).toBe(0)
    expect(
      (await caller.activities.parentCandidates({ ...mine, id: other.id })).map((row) => row.id)
    ).toEqual([])
    expect(await caller.activities.setStatus({ ...mine, id: grandchild.id, status: "done" })).toBeNull()
    expect(await caller.activities.rename({ ...mine, id: child.id, title: "Nope" })).toBeNull()
    await expect(createMany([draft(home.id, "Under", { parentId: child.id })])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })

    await unmark("activity", parent.id)
    expect(await get(grandchild.id)).toMatchObject({
      status: "todo",
      title: "Set 1",
      fields: { [reps.id]: 8 },
    })
    expect(await get(child.id)).toMatchObject({ title: "Bench" })
    expect(await caller.activityTypes.activityCount({ ...mine, typeId: type.id })).toBe(1)
    expect((await caller.activityFields.usage(mine))[reps.id]?.valueCount).toBe(1)
    expect(await caller.activities.openCountsByArea(mine)).toEqual({ [home.id]: 4 })
  })
})

describe("workspace isolation", () => {
  it("never shows or touches another workspace's activities", async () => {
    const { caller, draft, createMany, get, home, health } = await setup()
    const parent = draft(home.id, "Mine")
    await createMany([parent, draft(home.id, "Child", { parentId: parent.id })])
    const id = parent.id

    expect(await caller.activities.byId({ ...theirs, id })).toBeNull()
    expect(await caller.activities.detail({ ...theirs, id })).toBeNull()
    expect(await caller.activities.summary({ ...theirs, id })).toBeNull()
    expect(await caller.activities.list(theirs)).toEqual([])
    expect(await caller.activities.openCountsByArea(theirs)).toEqual({})
    expect(await caller.activities.subActivities({ ...theirs, parentId: id })).toEqual([])
    expect(await caller.activities.parentCandidates({ ...theirs, id })).toEqual([])

    expect(await caller.activities.toggleDone({ ...theirs, id })).toBeNull()
    expect(await caller.activities.setStatus({ ...theirs, id, status: "done" })).toBeNull()
    expect(await caller.activities.setParent({ ...theirs, id, parentId: null })).toBeNull()
    expect(await caller.activities.setDueDate({ ...theirs, id, dueDate: null })).toBeNull()
    expect(await caller.activities.setGoal({ ...theirs, id, goalId: null })).toBeNull()
    expect(await caller.activities.setTimer({ ...theirs, id, timer: null })).toBeNull()
    expect(await caller.activities.setSound({ ...theirs, id, sound: "bell" })).toBeNull()
    expect(await caller.activities.changeType({ ...theirs, id, typeId: null })).toBeNull()
    expect(await caller.activities.duplicate({ ...theirs, id })).toBeNull()
    await expect(
      caller.activities.moveToArea({ ...theirs, id, areaId: health.id })
    ).resolves.toBeNull()
    await expect(
      caller.activities.moveAllToArea({ ...theirs, fromAreaId: home.id, toAreaId: health.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      caller.activities.createMany({ ...theirs, activities: [draft(home.id, "Sneaky")] })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      caller.activities.addSeries({
        ...theirs,
        parentId: id,
        holder: draft(home.id, "Holder"),
        repeats: [draft(home.id, "Repeat")],
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    expect(await get(id)).toMatchObject({ status: "todo", title: "Mine", areaId: home.id })
    expect(await caller.activities.list(mine)).toHaveLength(2)
  })
})

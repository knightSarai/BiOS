import { afterEach, describe, expect, it } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64 } from "../content"
import { indexFolders, pathTo, ROOT_FOLDER_ID } from "../domain/tree"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import {
  AREAS_FOLDER_ID,
  areaActivitiesFolderId,
  GOALS_FOLDER_ID,
  ownerFolderId,
} from "../schema/notebook"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }
const isoFormat = { dateOrder: "YMD", dateSeparator: "-" } as const
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type Caller = Awaited<ReturnType<typeof openDataCaller>>["caller"]

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const health = await caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })
  const finance = await caller.areas.create({
    ...mine,
    name: "Finance",
    key: "FIN",
    color: "chart-5",
  })
  const createActivity = async (areaId: string, title: string) => {
    const [created] = await caller.activities.createMany({
      ...mine,
      activities: [{ id: uuidV7(), areaId, title, status: "todo" }],
    })
    return created!.id
  }
  const activityId = await createActivity(health.id, "Book sparring")
  const folderPath = async (folderId: string) =>
    pathTo(folderId, indexFolders(await caller.folders.list(mine))).map((folder) => folder.name)
  const documentFolder = async (documentId: string) =>
    (await caller.documents.byId({ ...mine, id: documentId }))?.folderId
  const createDocumentFor = async (owner: { kind: "area" | "activity" | "goal"; id: string }) =>
    (await caller.notebook.createDocumentFor({ ...mine, owner })).id
  return {
    caller,
    repos,
    health,
    finance,
    activityId,
    createActivity,
    folderPath,
    documentFolder,
    createDocumentFor,
  }
}

const loadDoc = async (caller: Caller, owner: ContentOwner) => {
  const loaded = await caller.content.load({ ...mine, owner })
  if (loaded.unchanged) throw new Error("expected content")
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
  return ydoc
}

const editBody = async (caller: Caller, owner: ContentOwner, edit: (ydoc: Y.Doc) => void) => {
  const ydoc = await loadDoc(caller, owner)
  const before = Y.encodeStateVector(ydoc)
  ydoc.transact(() => edit(ydoc))
  return caller.content.append({
    ...mine,
    id: uuidV7(),
    owner,
    update: bytesToBase64(Y.encodeStateAsUpdateV2(ydoc, before)),
  })
}

const titleElement = (ydoc: Y.Doc) => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  if (fragment.length === 0) {
    const title = new Y.XmlElement("title")
    fragment.insert(0, [title])
    return title
  }
  const title = fragment.get(0)
  if (!(title instanceof Y.XmlElement)) throw new Error("expected a title")
  return title
}

const retitle = (title: string) => (ydoc: Y.Doc) => {
  const element = titleElement(ydoc)
  element.delete(0, element.length)
  if (title !== "") element.insert(0, [new Y.XmlText(title)])
}

const mention = (targetKind: "document" | "activity", targetId: string) => {
  const element = new Y.XmlElement("mention")
  element.setAttribute("targetKind", targetKind)
  element.setAttribute("targetId", targetId)
  return element
}

const addParagraph =
  (text: string, ...children: Y.XmlElement[]) =>
  (ydoc: Y.Doc) => {
    titleElement(ydoc)
    const paragraph = new Y.XmlElement("paragraph")
    paragraph.setAttribute("id", `block-${text.length}`)
    paragraph.insert(0, [new Y.XmlText(text), ...children])
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, [paragraph])
  }

const titleText = (ydoc: Y.Doc) =>
  titleElement(ydoc)
    .toArray()
    .map((node) => node.toString())
    .join("")

describe("entity folders", () => {
  it("creates an activity's folder under its area on the first document, with derived ids", async () => {
    const { caller, repos, activityId, health, folderPath, documentFolder, createDocumentFor } =
      await setup()
    expect(await repos.folders.byOwner(`activity:${activityId}`)).toBeNull()

    const documentId = await createDocumentFor({ kind: "activity", id: activityId })

    const folderId = await documentFolder(documentId)
    expect(folderId).toBe(ownerFolderId(`activity:${activityId}`))
    expect(await folderPath(folderId!)).toEqual(["Areas", "Health", "Activities", "HLT-1 Book sparring"])
    const path = pathTo(folderId!, indexFolders(await caller.folders.list(mine)))
    expect(path.map((folder) => folder.id)).toEqual([
      AREAS_FOLDER_ID,
      ownerFolderId(`area:${health.id}`),
      areaActivitiesFolderId(health.id),
      ownerFolderId(`activity:${activityId}`),
    ])
    expect(path.map((folder) => folder.role)).toEqual(["areas", "plain", "area-activities", "plain"])
    expect(path.map((folder) => folder.followsOwner)).toEqual([false, true, false, true])
  })

  it("reuses the folder instead of creating a second one", async () => {
    const { caller, activityId, documentFolder, createDocumentFor } = await setup()
    const owner = { kind: "activity" as const, id: activityId }

    const [a, b] = await Promise.all([createDocumentFor(owner), createDocumentFor(owner)])

    expect(await documentFolder(a)).toBe(await documentFolder(b))
    const folders = await caller.folders.list(mine)
    expect(folders.filter((folder) => folder.role === "areas")).toHaveLength(1)
    expect(folders.filter((folder) => folder.ownerKey === `activity:${activityId}`)).toHaveLength(1)
  })

  it("follows the activity's title and area until the user renames the folder", async () => {
    const { caller, activityId, finance, folderPath, documentFolder, createDocumentFor } =
      await setup()
    const folderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!

    await caller.activities.rename({ ...mine, id: activityId, title: "Book light sparring" })
    await caller.activities.moveToArea({ ...mine, id: activityId, areaId: finance.id })
    expect(await folderPath(folderId)).toEqual([
      "Areas",
      "Finance",
      "Activities",
      "FIN-1 Book light sparring",
    ])

    await caller.folders.rename({ ...mine, id: folderId, name: "Sparring" })
    await caller.activities.rename({ ...mine, id: activityId, title: "Renamed again" })
    expect((await caller.folders.byId({ ...mine, id: folderId }))?.folder.name).toBe("Sparring")
  })

  it("follows a title typed into the activity's body", async () => {
    const { caller, activityId, documentFolder, createDocumentFor } = await setup()
    const folderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!

    const appended = await editBody(
      caller,
      { kind: "activity", id: activityId },
      retitle("Book hard sparring")
    )

    expect(appended.derivedChanged).toBe(true)
    expect((await caller.folders.byId({ ...mine, id: folderId }))?.folder.name).toBe(
      "HLT-1 Book hard sparring"
    )
  })

  it("follows every activity moved together to another area", async () => {
    const { caller, activityId, health, finance, folderPath, documentFolder, createDocumentFor } =
      await setup()
    const folderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!

    await caller.activities.moveAllToArea({ ...mine, fromAreaId: health.id, toAreaId: finance.id })

    expect(await folderPath(folderId)).toEqual(["Areas", "Finance", "Activities", "FIN-1 Book sparring"])
  })

  it("renames an area's folder with the area", async () => {
    const { caller, health, documentFolder, createDocumentFor } = await setup()
    const folderId = (await documentFolder(await createDocumentFor({ kind: "area", id: health.id })))!

    const updated = await caller.areas.update({ ...mine, id: health.id, name: "Body", color: "chart-3" })

    expect(updated).toMatchObject({ name: "Body", color: "chart-3" })
    expect((await caller.folders.byId({ ...mine, id: folderId }))?.folder.name).toBe("Body")
  })

  it("keeps following the area when the folder is renamed to the name it already has", async () => {
    const { caller, health, documentFolder, createDocumentFor } = await setup()
    const folderId = (await documentFolder(await createDocumentFor({ kind: "area", id: health.id })))!
    const current = (await caller.folders.byId({ ...mine, id: folderId }))!.folder.name

    await caller.folders.rename({ ...mine, id: folderId, name: ` ${current} ` })
    await caller.areas.update({ ...mine, id: health.id, name: "Body" })

    const folder = (await caller.folders.byId({ ...mine, id: folderId }))?.folder
    expect(folder).toMatchObject({ name: "Body", followsOwner: true })
  })

  it("files a goal's folder under Goals and follows its title", async () => {
    const { caller, folderPath, documentFolder, createDocumentFor } = await setup()
    const goal = await caller.goals.create({ ...mine, title: "Run a marathon" })
    const folderId = (await documentFolder(await createDocumentFor({ kind: "goal", id: goal.id })))!
    expect(await folderPath(folderId)).toEqual(["Goals", "Run a marathon"])
    expect(pathTo(folderId, indexFolders(await caller.folders.list(mine)))[0]?.id).toBe(
      GOALS_FOLDER_ID
    )

    await caller.goals.saveTitle({ ...mine, id: goal.id, title: "Run two marathons" })
    expect(await folderPath(folderId)).toEqual(["Goals", "Run two marathons"])
    await caller.goals.saveTitle({ ...mine, id: goal.id, title: "  " })
    expect(await folderPath(folderId)).toEqual(["Goals", "Untitled goal"])
  })

  it("refuses a document for an owner that doesn't exist", async () => {
    const { caller } = await setup()

    await expect(
      caller.notebook.createDocumentFor({ ...mine, owner: { kind: "goal", id: "missing" } })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await caller.folders.list(mine)).toEqual([])
  })
})

describe("moving documents", () => {
  it("keeps the old entity as an attachment, and Undo puts everything back", async () => {
    const { caller, activityId, createDocumentFor } = await setup()
    const documentId = await createDocumentFor({ kind: "activity", id: activityId })
    const knowledge = await caller.folders.create({ ...mine, name: "Knowledge" })
    const owner = { kind: "activity" as const, id: activityId }

    const result = await caller.documents.move({ ...mine, documentId, folderId: knowledge.id })

    expect(result).toMatchObject({
      move: { attachedOwner: `activity:${activityId}`, removedAttachment: null },
      targetLabel: "Knowledge",
      attachedLabel: "HLT-1 Book sparring",
    })
    const docs = await caller.notebook.entityDocuments({ ...mine, owner })
    expect(docs.inFolder).toHaveLength(0)
    expect(docs.attached.map((d) => d.id)).toEqual([documentId])
    expect(docs.attached[0]?.path).toEqual(["Knowledge"])

    await caller.documents.undoMove({ ...mine, move: result!.move })
    const back = await caller.notebook.entityDocuments({ ...mine, owner })
    expect(back.inFolder.map((d) => d.id)).toEqual([documentId])
    expect(back.attached).toHaveLength(0)
  })

  it("labels a move to the top of the notebook", async () => {
    const { caller } = await setup()
    const folder = await caller.folders.create({ ...mine, name: "Knowledge" })
    const document = await caller.documents.create({ ...mine, folderId: folder.id })

    const result = await caller.documents.move({
      ...mine,
      documentId: document.id,
      folderId: ROOT_FOLDER_ID,
    })

    expect(result).toMatchObject({ targetLabel: "the top of the notebook", attachedLabel: null })
  })

  it("drops an attachment once the document moves into that entity's folder, and Undo restores it", async () => {
    const { caller, repos, activityId, createDocumentFor, documentFolder } = await setup()
    const document = await caller.documents.create(mine)
    await caller.notebook.attach({
      ...mine,
      documentId: document.id,
      ownerKey: `activity:${activityId}`,
    })
    const folderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!

    const result = await caller.documents.move({ ...mine, documentId: document.id, folderId })

    expect(result?.move.removedAttachment).toBe(`activity:${activityId}`)
    expect(await repos.attachments.forDocument(document.id)).toHaveLength(0)
    await caller.documents.undoMove({ ...mine, move: result!.move })
    expect(await repos.attachments.forDocument(document.id)).toMatchObject([
      { ownerKey: `activity:${activityId}` },
    ])
    expect(await documentFolder(document.id)).toBe(ROOT_FOLDER_ID)
  })

  it("lists an area's own documents without its activities' documents", async () => {
    const { caller, activityId, health, createDocumentFor } = await setup()
    await createDocumentFor({ kind: "activity", id: activityId })
    const plan = await createDocumentFor({ kind: "area", id: health.id })

    const docs = await caller.notebook.entityDocuments({
      ...mine,
      owner: { kind: "area", id: health.id },
    })

    expect(docs.inFolder.map((d) => d.id)).toEqual([plan])
    expect(docs.folderPath).toEqual(["Areas", "Health"])
  })

  it("refuses a folder that doesn't exist", async () => {
    const { caller } = await setup()
    const document = await caller.documents.create(mine)

    await expect(
      caller.documents.move({ ...mine, documentId: document.id, folderId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("moving folders", () => {
  it("won't move system folders", async () => {
    const { caller, health, activityId, createDocumentFor } = await setup()
    await createDocumentFor({ kind: "activity", id: activityId })
    const knowledge = await caller.folders.create({ ...mine, name: "Knowledge" })

    await expect(
      caller.folders.move({ ...mine, folderId: AREAS_FOLDER_ID, parentId: knowledge.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This folder can't be moved." })
    await expect(
      caller.folders.move({
        ...mine,
        folderId: areaActivitiesFolderId(health.id),
        parentId: knowledge.id,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("refuses to move a folder into its own child", async () => {
    const { caller } = await setup()
    const parent = await caller.folders.create({ ...mine, name: "Parent" })
    const child = await caller.folders.create({ ...mine, parentId: parent.id, name: "Child" })

    await expect(
      caller.folders.move({ ...mine, folderId: parent.id, parentId: child.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A folder can't go inside itself." })
    await expect(
      caller.folders.move({ ...mine, folderId: parent.id, parentId: parent.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await caller.folders.byId({ ...mine, id: parent.id }))?.folder.parentId).toBe(
      ROOT_FOLDER_ID
    )
  })

  it("keeps the entity attached when a subfolder leaves its folder, and Undo detaches", async () => {
    const { caller, activityId, createDocumentFor, documentFolder } = await setup()
    const activityFolderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!
    const notes = await caller.folders.create({ ...mine, parentId: activityFolderId, name: "Notes" })
    const document = await caller.documents.create({ ...mine, folderId: notes.id })
    const knowledge = await caller.folders.create({ ...mine, name: "Knowledge" })
    const owner = { kind: "activity" as const, id: activityId }

    const result = await caller.folders.move({ ...mine, folderId: notes.id, parentId: knowledge.id })

    expect(result).toMatchObject({
      move: { attachedOwner: `activity:${activityId}`, attachedDocumentIds: [document.id] },
      targetLabel: "Knowledge",
    })
    expect((await caller.notebook.entityDocuments({ ...mine, owner })).attached.map((d) => d.id))
      .toEqual([document.id])

    await caller.folders.undoMove({ ...mine, move: result!.move })
    const back = await caller.notebook.entityDocuments({ ...mine, owner })
    expect(back.inFolder.map((d) => d.id)).toContain(document.id)
    expect(back.inFolder).toHaveLength(2)
    expect(back.attached).toHaveLength(0)
    expect((await caller.folders.byId({ ...mine, id: notes.id }))?.folder.parentId).toBe(
      activityFolderId
    )
  })

  it("stops an entity folder following its owner once moved, and Undo makes it follow again", async () => {
    const { caller, activityId, createDocumentFor, documentFolder } = await setup()
    const folderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!
    const archive = await caller.folders.create({ ...mine, name: "Archive" })

    const result = await caller.folders.move({ ...mine, folderId, parentId: archive.id })
    expect((await caller.folders.byId({ ...mine, id: folderId }))?.folder.followsOwner).toBe(false)
    expect(result?.move.attachedDocumentIds).toEqual([])

    await caller.folders.undoMove({ ...mine, move: result!.move })
    expect((await caller.folders.byId({ ...mine, id: folderId }))?.folder).toMatchObject({
      followsOwner: true,
      parentId: areaActivitiesFolderId((await caller.activities.byId({ ...mine, id: activityId }))!.areaId),
    })
  })

  it("reorders a folder among its siblings", async () => {
    const { caller } = await setup()
    const a = await caller.folders.create({ ...mine, name: "A" })
    const b = await caller.folders.create({ ...mine, name: "B" })

    await caller.folders.reorder({ ...mine, id: b.id, sortKey: "0V" })

    expect((await caller.folders.list(mine)).map((folder) => folder.id)).toEqual([b.id, a.id])
  })
})

describe("folders.create and rename", () => {
  it("keeps a client id, names a blank folder, and refuses a taken id or a missing parent", async () => {
    const { caller } = await setup()
    const id = uuidV7()

    expect(await caller.folders.create({ ...mine, id, name: "  " })).toMatchObject({
      id,
      name: "Untitled folder",
      parentId: ROOT_FOLDER_ID,
      role: "plain",
      ownerKey: null,
      followsOwner: false,
    })
    await expect(caller.folders.create({ ...mine, id, name: "Again" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await expect(
      caller.folders.create({ ...mine, parentId: "missing", name: "Orphan" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("ignores a blank rename", async () => {
    const { caller } = await setup()
    const folder = await caller.folders.create({ ...mine, name: "Knowledge" })

    expect((await caller.folders.rename({ ...mine, id: folder.id, name: "  " }))?.name).toBe(
      "Knowledge"
    )
    expect((await caller.folders.rename({ ...mine, id: folder.id, name: " AWS " }))?.name).toBe("AWS")
  })
})

describe("document details", () => {
  it("reports where a document belongs, its attachments and backlinks", async () => {
    const { caller, activityId, health, createDocumentFor } = await setup()
    const documentId = await createDocumentFor({ kind: "activity", id: activityId })
    await caller.notebook.attach({ ...mine, documentId, ownerKey: `area:${health.id}` })
    const other = await caller.documents.create({ ...mine, title: "Boxing plan" })
    await editBody(
      caller,
      { kind: "document", id: other.id },
      addParagraph("See ", mention("document", documentId))
    )
    const otherActivity = await caller.activities.createMany({
      ...mine,
      activities: [{ id: uuidV7(), areaId: health.id, title: "Warm up", status: "todo" }],
    })
    await editBody(
      caller,
      { kind: "activity", id: otherActivity[0]!.id },
      addParagraph("Read ", mention("document", documentId))
    )

    const details = await caller.notebook.documentDetails({ ...mine, documentId })

    expect(details?.belongsTo).toMatchObject({ kind: "activity", activityKey: "HLT-1" })
    expect(details?.attachedTo.map((o) => o.title)).toEqual(["Health"])
    expect(details?.mentionedIn).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "document", document: expect.objectContaining({ id: other.id }) }),
        expect.objectContaining({
          kind: "owner",
          owner: expect.objectContaining({ kind: "activity", title: "Warm up" }),
        }),
      ])
    )
    expect(details?.mentionedIn).toHaveLength(2)
    expect(details?.folderPath.map((folder) => folder.name)).toEqual([
      "Areas",
      "Health",
      "Activities",
      "HLT-1 Book sparring",
    ])

    await caller.activities.delete({ ...mine, id: otherActivity[0]!.id })
    expect((await caller.notebook.documentDetails({ ...mine, documentId }))?.mentionedIn).toHaveLength(1)
  })

  it("leaves the owning entity out of attachedTo", async () => {
    const { caller, activityId, createDocumentFor } = await setup()
    const documentId = await createDocumentFor({ kind: "activity", id: activityId })
    await caller.notebook.attach({ ...mine, documentId, ownerKey: `activity:${activityId}` })

    const details = await caller.notebook.documentDetails({ ...mine, documentId })

    expect(details?.attachedTo).toEqual([])
  })

  it("returns null for a missing document and refuses to attach one", async () => {
    const { caller } = await setup()

    expect(await caller.notebook.documentDetails({ ...mine, documentId: "missing" })).toBeNull()
    expect(
      await caller.notebook.attach({ ...mine, documentId: "missing", ownerKey: "goal:g" })
    ).toBe(false)
  })

  it("refuses a link to something that isn't an area, activity or goal", async () => {
    const { caller } = await setup()
    const document = await caller.documents.create(mine)

    await expect(
      caller.notebook.attach({ ...mine, documentId: document.id, ownerKey: "folder:x" as "goal:x" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("attaches once and detaches", async () => {
    const { caller, repos } = await setup()
    const document = await caller.documents.create(mine)
    const link = { ...mine, documentId: document.id, ownerKey: "goal:g" as const }

    expect(await caller.notebook.attach(link)).toBe(true)
    expect(await caller.notebook.attach(link)).toBe(false)
    await caller.notebook.detach(link)
    expect(await repos.attachments.forDocument(document.id)).toEqual([])
  })
})

describe("notebook.tree and owners", () => {
  it("reads a folder whose owner is gone as an ordinary folder, and Undo brings the link back", async () => {
    const { caller, createDocumentFor } = await setup()
    const goal = await caller.goals.create({ ...mine, title: "Run a marathon" })
    const documentId = await createDocumentFor({ kind: "goal", id: goal.id })
    const ownerFolder = ownerFolderId(`goal:${goal.id}`)

    const before = await caller.notebook.tree(mine)
    expect(before.folders.find((folder) => folder.id === ownerFolder)?.ownerKey).toBe(`goal:${goal.id}`)
    expect(before.documents.map((document) => document.id)).toEqual([documentId])

    await caller.goals.delete({ ...mine, id: goal.id })
    const after = await caller.notebook.tree(mine)
    expect(after.folders.find((folder) => folder.id === ownerFolder)?.ownerKey).toBeNull()

    await caller.goals.restore({ ...mine, id: goal.id })
    const restored = await caller.notebook.tree(mine)
    expect(restored.folders.find((folder) => folder.id === ownerFolder)?.ownerKey).toBe(
      `goal:${goal.id}`
    )
  })

  it("lists every activity, goal and area as an owner", async () => {
    const { caller, activityId, health, finance } = await setup()
    const goal = await caller.goals.create({ ...mine, title: "Run a marathon" })

    const owners = await caller.notebook.owners(mine)

    expect(owners).toEqual([
      {
        kind: "activity",
        id: activityId,
        ownerKey: `activity:${activityId}`,
        title: "Book sparring",
        activityKey: "HLT-1",
        status: "todo",
        areaId: health.id,
        areaName: "Health",
      },
      {
        kind: "goal",
        id: goal.id,
        ownerKey: `goal:${goal.id}`,
        title: "Run a marathon",
        status: "one-day",
        icon: null,
      },
      { kind: "area", id: health.id, ownerKey: `area:${health.id}`, title: "Health", color: "chart-2" },
      { kind: "area", id: finance.id, ownerKey: `area:${finance.id}`, title: "Finance", color: "chart-5" },
    ])
    expect(await caller.notebook.owners(theirs)).toEqual([])
  })
})

describe("daily notes (SL4)", () => {
  it("creates the note once, under Journal, Daily, year and month, with a titled body", async () => {
    const { caller, folderPath } = await setup()

    const [a, b] = await Promise.all([
      caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat }),
      caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat }),
    ])

    expect(a.id).toBe(b.id)
    expect(a.title).toBe("2026-11-07")
    expect(await folderPath(a.folderId)).toEqual(["Journal", "Daily", "2026", "Nov"])
    expect((await caller.folders.list(mine)).filter((f) => f.name === "Nov")).toHaveLength(1)
    const ydoc = await loadDoc(caller, { kind: "document", id: a.id })
    expect(titleText(ydoc)).toBe("2026-11-07")
    const loaded = await caller.content.load({ ...mine, owner: { kind: "document", id: a.id } })
    expect(a.derivedFrom).toBe(loaded.head)
  })

  it("titles the note with the workspace date format and keeps a client id", async () => {
    const { caller } = await setup()
    const documentId = uuidV7()

    const note = await caller.notebook.ensureDailyNote({
      ...mine,
      date: "2026-11-07",
      format: { dateOrder: "DMY", dateSeparator: "/" },
      documentId,
    })

    expect(note).toMatchObject({ id: documentId, title: "07/11/2026" })
  })

  it("refuses a date that isn't a calendar date", async () => {
    const { caller } = await setup()

    await expect(
      caller.notebook.ensureDailyNote({ ...mine, date: "next week", format: isoFormat })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("makes a new note when the old one was moved or renamed", async () => {
    const { caller } = await setup()
    const first = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })
    const elsewhere = await caller.folders.create({ ...mine, name: "Elsewhere" })
    await caller.documents.move({ ...mine, documentId: first.id, folderId: elsewhere.id })

    const second = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })
    expect(second.id).not.toBe(first.id)

    await caller.documents.rename({ ...mine, id: second.id, title: "Saturday" })
    const third = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })
    expect(third.id).not.toBe(second.id)
  })

  it("lets the Journal folder be moved, and starts a new one at the top level", async () => {
    const { caller, folderPath } = await setup()
    const first = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })
    const journal = (await caller.folders.list(mine)).find((folder) => folder.name === "Journal")
    const archive = await caller.folders.create({ ...mine, name: "Archive" })
    await caller.folders.move({ ...mine, folderId: journal!.id, parentId: archive.id })

    const next = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-08", format: isoFormat })

    expect(await folderPath(next.folderId)).toEqual(["Journal", "Daily", "2026", "Nov"])
    expect(next.folderId).not.toBe(first.folderId)
    expect(await folderPath(first.folderId)).toEqual(["Archive", "Journal", "Daily", "2026", "Nov"])
  })

  it("files into a Journal folder the user already has", async () => {
    const { caller } = await setup()
    const journal = await caller.folders.create({ ...mine, name: "Journal" })

    const note = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })

    const path = pathTo(note.folderId, indexFolders(await caller.folders.list(mine)))
    expect(path[0]?.id).toBe(journal.id)
  })

  it("starts a fresh note when that day's note was deleted", async () => {
    const { caller } = await setup()
    const first = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })
    await caller.documents.delete({ ...mine, id: first.id })

    const second = await caller.notebook.ensureDailyNote({ ...mine, date: "2026-11-07", format: isoFormat })

    expect(second.id).not.toBe(first.id)
    expect(second.folderId).toBe(first.folderId)
  })
})

describe("deleting folders (D21)", () => {
  it("hides a folder with everything in it behind one marker, and Undo restores it all", async () => {
    const { caller, repos, folderPath } = await setup()
    const knowledge = await caller.folders.create({ ...mine, name: "Knowledge" })
    const aws = await caller.folders.create({ ...mine, parentId: knowledge.id, name: "AWS" })
    const document = await caller.documents.create({ ...mine, folderId: aws.id, title: "IAM notes" })
    const outside = await caller.documents.create({ ...mine, title: "Outside" })
    await caller.notebook.attach({ ...mine, documentId: document.id, ownerKey: "area:x" })
    await editBody(
      caller,
      { kind: "document", id: document.id },
      addParagraph("See ", mention("document", outside.id))
    )

    expect(await caller.folders.delete({ ...mine, id: knowledge.id })).toEqual({ id: knowledge.id })

    expect(await caller.folders.list(mine)).toEqual([])
    expect(await caller.documents.byId({ ...mine, id: document.id })).toBeNull()
    expect((await caller.documents.list(mine)).map((row) => row.id)).toEqual([outside.id])
    expect(await repos.attachments.forDocument(document.id)).toEqual([])
    expect(await repos.attachments.forOwner("area:x")).toEqual([])
    expect(await repos.mentions.backlinksTo(`document:${outside.id}`)).toEqual([])
    expect((await caller.notebook.tree(mine)).documents.map((row) => row.id)).toEqual([outside.id])

    expect(await caller.folders.restore({ ...mine, id: knowledge.id })).toBe(true)
    expect((await caller.documents.byId({ ...mine, id: document.id }))?.title).toBe("IAM notes")
    expect(await folderPath(aws.id)).toEqual(["Knowledge", "AWS"])
    expect(await repos.attachments.forDocument(document.id)).toHaveLength(1)
    expect(await repos.mentions.backlinksTo(`document:${outside.id}`)).toHaveLength(1)
    expect(await caller.folders.restore({ ...mine, id: knowledge.id })).toBe(false)
  })

  it("never deletes or reads another workspace's folders", async () => {
    const { caller } = await setup()
    const folder = await caller.folders.create({ ...theirs, name: "Private" })

    expect(await caller.folders.byId({ ...mine, id: folder.id })).toBeNull()
    expect(await caller.folders.delete({ ...mine, id: folder.id })).toBeNull()
    expect(await caller.folders.rename({ ...mine, id: folder.id, name: "Mine" })).toBeNull()
    expect(await caller.folders.list(mine)).toEqual([])
    expect(await caller.folders.list(theirs)).toMatchObject([{ id: folder.id, name: "Private" }])
  })

  it("gives a restored folder a free sort key when its old one was taken", async () => {
    const { caller } = await setup()
    const first = await caller.folders.create({ ...mine, name: "First" })
    await caller.folders.delete({ ...mine, id: first.id })
    const second = await caller.folders.create({ ...mine, name: "Second" })
    expect(second.sortKey).toBe(first.sortKey)

    await caller.folders.restore({ ...mine, id: first.id })

    const restored = await caller.folders.byId({ ...mine, id: first.id })
    expect(restored?.folder.sortKey).not.toBe(second.sortKey)
    expect(second.sortKey < restored!.folder.sortKey).toBe(true)
  })

  it("brings back an entity's deleted folder without the things deleted inside it", async () => {
    const { caller, health, documentFolder, createDocumentFor } = await setup()
    const old = await createDocumentFor({ kind: "area", id: health.id })
    const folderId = (await documentFolder(old))!
    const sub = await caller.folders.create({ ...mine, parentId: folderId, name: "Sub" })
    await caller.folders.delete({ ...mine, id: folderId })

    const fresh = await createDocumentFor({ kind: "area", id: health.id })

    expect(await documentFolder(fresh)).toBe(folderId)
    expect(await caller.documents.byId({ ...mine, id: old })).toBeNull()
    expect(await caller.folders.byId({ ...mine, id: sub.id })).toBeNull()
    const docs = await caller.notebook.entityDocuments({
      ...mine,
      owner: { kind: "area", id: health.id },
    })
    expect(docs.inFolder.map((d) => d.id)).toEqual([fresh])
    expect(await caller.folders.restore({ ...mine, id: sub.id })).toBe(true)
    expect(await caller.documents.restore({ ...mine, id: old })).toBe(true)
    expect(await documentFolder(old)).toBe(folderId)
  })

  it("won't rename or delete system folders", async () => {
    const { caller, health, activityId, createDocumentFor, documentFolder } = await setup()
    const healthDoc = await createDocumentFor({ kind: "area", id: health.id })
    await createDocumentFor({ kind: "activity", id: activityId })
    for (const id of [AREAS_FOLDER_ID, areaActivitiesFolderId(health.id)]) {
      await expect(caller.folders.delete({ ...mine, id })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "This folder can't be deleted.",
      })
      await expect(caller.folders.rename({ ...mine, id, name: "Renamed" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "This folder can't be renamed.",
      })
    }

    expect((await caller.folders.byId({ ...mine, id: AREAS_FOLDER_ID }))?.folder.name).toBe("Areas")
    expect(await documentFolder(healthDoc)).toBe(ownerFolderId(`area:${health.id}`))
  })
})

describe("areas.delete", () => {
  it("moves its activities and documents to the other area, keeping their order", async () => {
    const {
      caller,
      repos,
      health,
      finance,
      activityId,
      createActivity,
      folderPath,
      documentFolder,
      createDocumentFor,
    } = await setup()
    const secondId = await createActivity(health.id, "Stretch")
    await createActivity(finance.id, "Pay rates")
    const activityFolderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!
    const documentId = await createDocumentFor({ kind: "area", id: health.id })
    const areaFolderId = ownerFolderId(`area:${health.id}`)
    const sub = await caller.folders.create({ ...mine, parentId: areaFolderId, name: "Plans" })

    const result = await caller.areas.delete({ ...mine, id: health.id, intoAreaId: finance.id })

    expect(result).toMatchObject({ moved: 2, into: { id: finance.id } })
    expect(await caller.areas.byId({ ...mine, id: health.id })).toBeNull()
    expect(await repos.deletions.has(`area:${health.id}`)).toBe(true)
    const first = await caller.activities.byId({ ...mine, id: activityId })
    const second = await caller.activities.byId({ ...mine, id: secondId })
    expect([first?.areaId, first?.number]).toEqual([finance.id, 2])
    expect([second?.areaId, second?.number]).toEqual([finance.id, 3])
    expect(await repos.activities.maxNumberInArea(finance.id)).toBe(3)
    expect(await folderPath(activityFolderId)).toEqual([
      "Areas",
      "Finance",
      "Activities",
      "FIN-2 Book sparring",
    ])
    expect(await caller.folders.byId({ ...mine, id: areaActivitiesFolderId(health.id) })).toBeNull()

    const releasedId = (await documentFolder(documentId))!
    expect(releasedId).not.toBe(areaFolderId)
    expect(releasedId).toMatch(UUID_V7)
    expect(await repos.folders.byIdIncludingDeleted(areaFolderId)).toBeNull()
    expect((await caller.folders.byId({ ...mine, id: releasedId }))?.folder).toMatchObject({
      name: "Health",
      role: "plain",
      ownerKey: null,
      followsOwner: false,
      parentId: ownerFolderId(`area:${finance.id}`),
    })
    expect((await caller.folders.byId({ ...mine, id: sub.id }))?.folder.parentId).toBe(releasedId)
    const docs = await caller.notebook.entityDocuments({
      ...mine,
      owner: { kind: "area", id: finance.id },
    })
    expect(docs.inFolder.map((document) => document.id)).toEqual([documentId])
    expect(docs.inFolder[0]?.path).toEqual(["Areas", "Finance", "Health"])
  })

  it("releases an Activities folder that still holds something, keeping deleted rows pointed at it", async () => {
    const { caller, health, finance, activityId, documentFolder, createDocumentFor } = await setup()
    const activityFolderId = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!
    await caller.folders.rename({ ...mine, id: activityFolderId, name: "Sparring" })
    const areaFolderId = ownerFolderId(`area:${health.id}`)
    const kept = await caller.documents.create({ ...mine, folderId: areaFolderId })
    const deleted = await caller.documents.create({ ...mine, folderId: areaFolderId })
    await caller.documents.delete({ ...mine, id: deleted.id })

    await caller.areas.delete({ ...mine, id: health.id, intoAreaId: finance.id })

    const activities = (await caller.folders.byId({ ...mine, id: activityFolderId }))!.path
    expect(activities.map((folder) => folder.name)).toEqual([
      "Areas",
      "Finance",
      "Health",
      "Activities",
      "Sparring",
    ])
    const releasedActivities = activities[3]!
    expect(releasedActivities).toMatchObject({ role: "plain", ownerKey: null, followsOwner: false })
    expect(releasedActivities.id).toMatch(UUID_V7)
    const releasedArea = (await documentFolder(kept.id))!
    expect(releasedActivities.parentId).toBe(releasedArea)
    expect(await caller.documents.restore({ ...mine, id: deleted.id })).toBe(true)
    expect(await documentFolder(deleted.id)).toBe(releasedArea)
  })

  it("drops an empty folder and detaches documents that were only attached", async () => {
    const { caller, repos, health, finance, documentFolder } = await setup()
    await caller.activities.moveAllToArea({ ...mine, fromAreaId: health.id, toAreaId: finance.id })
    const document = await caller.notebook.createDocumentFor({
      ...mine,
      owner: { kind: "area", id: health.id },
    })
    await caller.documents.move({ ...mine, documentId: document.id, folderId: ROOT_FOLDER_ID })
    const elsewhere = await caller.documents.create(mine)
    await caller.notebook.attach({ ...mine, documentId: elsewhere.id, ownerKey: `area:${health.id}` })

    await caller.areas.delete({ ...mine, id: health.id, intoAreaId: finance.id })

    expect(await repos.folders.byOwner(`area:${health.id}`)).toBeNull()
    expect((await caller.folders.list(mine)).some((folder) => folder.name === "Health")).toBe(false)
    expect(await repos.attachments.forDocument(elsewhere.id)).toEqual([])
    expect(await repos.attachments.forDocument(document.id)).toEqual([])
    expect(await documentFolder(elsewhere.id)).toBe(ROOT_FOLDER_ID)
  })

  it("leaves a folder the user moved where they put it", async () => {
    const { caller, health, finance, folderPath, documentFolder, createDocumentFor } = await setup()
    await caller.activities.moveAllToArea({ ...mine, fromAreaId: health.id, toAreaId: finance.id })
    const documentId = await createDocumentFor({ kind: "area", id: health.id })
    const folderId = (await documentFolder(documentId))!
    const archive = await caller.folders.create({ ...mine, name: "Archive" })
    await caller.folders.move({ ...mine, folderId, parentId: archive.id })

    await caller.areas.delete({ ...mine, id: health.id, intoAreaId: finance.id })

    const releasedId = (await documentFolder(documentId))!
    expect(releasedId).not.toBe(folderId)
    expect(await folderPath(releasedId)).toEqual(["Archive", "Health"])
    expect((await caller.folders.byId({ ...mine, id: releasedId }))?.folder.ownerKey).toBeNull()
  })

  it("won't delete the first area, the area it moves into, or a missing area", async () => {
    const { caller, health } = await setup()
    const first = await caller.areas.ensureDefault({ ...mine, workspaceName: "Knight Life" })

    await expect(
      caller.areas.delete({ ...mine, id: first.id, intoAreaId: health.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "The first area can't be deleted." })
    await expect(
      caller.areas.delete({ ...mine, id: health.id, intoAreaId: health.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick another area to move to." })
    await expect(
      caller.areas.delete({ ...mine, id: health.id, intoAreaId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await caller.areas.byId({ ...mine, id: first.id })).not.toBeNull()
    expect(await caller.areas.byId({ ...mine, id: health.id })).not.toBeNull()
  })

  it("refuses when the other area's folder sits inside this one's, and changes nothing", async () => {
    const { caller, health, finance, activityId, documentFolder, createDocumentFor } = await setup()
    const healthFolder = (await documentFolder(await createDocumentFor({ kind: "area", id: health.id })))!
    const financeFolder = (await documentFolder(
      await createDocumentFor({ kind: "area", id: finance.id })
    ))!
    await caller.folders.move({ ...mine, folderId: financeFolder, parentId: healthFolder })

    await expect(
      caller.areas.delete({ ...mine, id: health.id, intoAreaId: finance.id })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Finance's folder is inside Health's folder. Move it out in the Notebook first.",
    })
    expect((await caller.activities.byId({ ...mine, id: activityId }))?.areaId).toBe(health.id)
    expect(await caller.areas.byId({ ...mine, id: health.id })).not.toBeNull()
  })
})

describe("content write-back (SL6)", () => {
  it("writes a document's title, excerpt and mentions from its body", async () => {
    const { caller, repos } = await setup()
    const target = await caller.documents.create({ ...mine, title: "Target" })
    const document = await caller.documents.create({ ...mine, title: "Draft" })
    const owner = { kind: "document" as const, id: document.id }

    const retitled = await editBody(caller, owner, retitle("Boxing plan"))
    expect(retitled.derivedChanged).toBe(true)
    expect(await caller.documents.byId({ ...mine, id: document.id })).toMatchObject({
      title: "Boxing plan",
      derivedFrom: retitled.head,
    })

    const linked = await editBody(caller, owner, addParagraph("Three rounds ", mention("document", target.id)))
    expect(linked.derivedChanged).toBe(true)
    expect(await caller.documents.byId({ ...mine, id: document.id })).toMatchObject({
      excerpt: "Three rounds",
      derivedFrom: linked.head,
    })
    expect(await repos.mentions.listForSource(`document:${document.id}`)).toMatchObject([
      { targetKey: `document:${target.id}`, blockId: "block-13" },
    ])

    const quiet = await editBody(caller, owner, (ydoc) => {
      ydoc.getMap("drawings").set("d1", "x")
    })
    expect(quiet.derivedChanged).toBe(false)
    expect((await caller.documents.byId({ ...mine, id: document.id }))?.derivedFrom).toBe(quiet.head)
  })

  it("stores an empty title, so a document can go back to untitled", async () => {
    const { caller } = await setup()
    const document = await caller.documents.create({ ...mine, title: "Draft" })

    const appended = await editBody(caller, { kind: "document", id: document.id }, retitle(""))

    expect(appended.derivedChanged).toBe(true)
    expect((await caller.documents.byId({ ...mine, id: document.id }))?.title).toBe("")
  })

  it("never counts a self-mention, and says when only the mentions changed", async () => {
    const { caller, repos } = await setup()
    const target = await caller.documents.create({ ...mine, title: "Target" })
    const document = await caller.documents.create({ ...mine, title: "Plan" })
    const owner = { kind: "document" as const, id: document.id }
    await editBody(caller, owner, addParagraph("Body"))

    const self = await editBody(caller, owner, addParagraph("x", mention("document", document.id)))
    expect(await repos.mentions.listForSource(`document:${document.id}`)).toEqual([])

    const linked = await editBody(caller, owner, (ydoc) => {
      const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
      const last = fragment.get(fragment.length - 1) as Y.XmlElement
      last.insert(last.length, [mention("document", target.id)])
    })
    expect(self.derivedChanged).toBe(false)
    expect(linked.derivedChanged).toBe(true)
  })

  it("catches up a document whose body changed through sync, without counting it as an edit", async () => {
    const { caller, repos } = await setup()
    const document = await caller.documents.create({ ...mine, title: "Draft" })
    const owner = { kind: "document" as const, id: document.id }
    const ydoc = await loadDoc(caller, owner)
    const before = Y.encodeStateVector(ydoc)
    ydoc.transact(() => retitle("Synced title")(ydoc))
    await repos.contentUpdates.append({
      id: uuidV7(),
      ownerKind: "document",
      ownerId: document.id,
      update: Y.encodeStateAsUpdateV2(ydoc, before),
      createdAt: document.createdAt,
    })

    const loaded = await caller.content.load({ ...mine, owner })

    expect(await caller.documents.byId({ ...mine, id: document.id })).toMatchObject({
      title: "Synced title",
      derivedFrom: loaded.head,
      updatedAt: document.updatedAt,
    })
  })

  it("writes an activity's mentions from its body, and counts a mention-only change", async () => {
    const { caller, repos, activityId } = await setup()
    const document = await caller.documents.create({ ...mine, title: "Plan" })

    const appended = await editBody(
      caller,
      { kind: "activity", id: activityId },
      addParagraph("Read ", mention("document", document.id))
    )

    expect(appended.derivedChanged).toBe(true)
    expect(await repos.mentions.listForSource(`activity:${activityId}`)).toMatchObject([
      { targetKey: `document:${document.id}` },
    ])
    expect((await repos.mentions.backlinksTo(`document:${document.id}`)).map((row) => row.sourceKey))
      .toEqual([`activity:${activityId}`])
  })

  it("copies and repoints mention rows when an activity is duplicated", async () => {
    const { caller, repos, health, activityId, createActivity } = await setup()
    const childId = (
      await caller.activities.createMany({
        ...mine,
        activities: [{ id: uuidV7(), areaId: health.id, title: "Gloves", status: "todo", parentId: activityId }],
      })
    )[0]!.id
    const outside = await createActivity(health.id, "Outside")
    const document = await caller.documents.create({ ...mine, title: "Plan" })
    await editBody(
      caller,
      { kind: "activity", id: activityId },
      addParagraph(
        "See ",
        mention("activity", childId),
        mention("activity", outside),
        mention("document", document.id)
      )
    )

    const copy = await caller.activities.duplicate({ ...mine, id: activityId })

    const copiedChild = (await caller.activities.subActivities({ ...mine, parentId: copy!.id }))[0]!
    const rows = await repos.mentions.listForSource(`activity:${copy!.id}`)
    expect(rows.map((row) => row.targetKey).sort()).toEqual(
      [`activity:${copiedChild.id}`, `activity:${outside}`, `document:${document.id}`].sort()
    )
    expect(rows.every((row) => row.id === `activity:${copy!.id}>${row.targetKey}`)).toBe(true)
  })
})

describe("undoing moves", () => {
  it("refuses an undo that would put a folder inside itself", async () => {
    const { caller } = await setup()
    const a = await caller.folders.create({ ...mine, name: "A" })
    const b = await caller.folders.create({ ...mine, name: "B" })
    const f = await caller.folders.create({ ...mine, parentId: a.id, name: "F" })

    const first = await caller.folders.move({ ...mine, folderId: f.id, parentId: b.id })
    await caller.folders.move({ ...mine, folderId: a.id, parentId: f.id })

    await expect(caller.folders.undoMove({ ...mine, move: first!.move })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A folder can't go inside itself.",
    })
    const byId = indexFolders(await caller.folders.list(mine))
    expect(byId.get(f.id)?.parentId).toBe(b.id)
    expect(byId.get(a.id)?.parentId).toBe(f.id)
    expect(pathTo(a.id, byId).map((folder) => folder.name)).toEqual(["B", "F", "A"])
  })

  it("refuses to undo a move onto a system folder", async () => {
    const { caller, activityId, createDocumentFor } = await setup()
    await createDocumentFor({ kind: "activity", id: activityId })
    const knowledge = await caller.folders.create({ ...mine, name: "Knowledge" })

    await expect(
      caller.folders.undoMove({
        ...mine,
        move: {
          folderId: AREAS_FOLDER_ID,
          previous: { parentId: knowledge.id, sortKey: "a0", followsOwner: false },
          expected: { parentId: ROOT_FOLDER_ID, sortKey: "a0" },
          attachedOwner: null,
          attachedDocumentIds: [],
        },
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This folder can't be moved." })
    expect((await caller.folders.byId({ ...mine, id: AREAS_FOLDER_ID }))?.folder.parentId).toBe(
      ROOT_FOLDER_ID
    )
  })

  it("refuses to undo a folder move back into a deleted parent", async () => {
    const { caller } = await setup()
    const from = await caller.folders.create({ ...mine, name: "From" })
    const to = await caller.folders.create({ ...mine, name: "To" })
    const f = await caller.folders.create({ ...mine, parentId: from.id, name: "F" })
    const result = await caller.folders.move({ ...mine, folderId: f.id, parentId: to.id })
    await caller.folders.delete({ ...mine, id: from.id })

    await expect(caller.folders.undoMove({ ...mine, move: result!.move })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    expect((await caller.folders.byId({ ...mine, id: f.id }))?.folder.parentId).toBe(to.id)
  })

  it("refuses to undo a document move back into a deleted folder", async () => {
    const { caller, documentFolder } = await setup()
    const from = await caller.folders.create({ ...mine, name: "From" })
    const to = await caller.folders.create({ ...mine, name: "To" })
    const document = await caller.documents.create({ ...mine, folderId: from.id })
    const result = await caller.documents.move({ ...mine, documentId: document.id, folderId: to.id })
    await caller.folders.delete({ ...mine, id: from.id })

    await expect(caller.documents.undoMove({ ...mine, move: result!.move })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    expect(await documentFolder(document.id)).toBe(to.id)
  })

  it("ignores an undo for a folder or document that is gone", async () => {
    const { caller } = await setup()
    const a = await caller.folders.create({ ...mine, name: "A" })
    const b = await caller.folders.create({ ...mine, name: "B" })
    const folderMove = await caller.folders.move({ ...mine, folderId: b.id, parentId: a.id })
    const document = await caller.documents.create({ ...mine, folderId: a.id })
    const documentMove = await caller.documents.move({
      ...mine,
      documentId: document.id,
      folderId: ROOT_FOLDER_ID,
    })
    await caller.folders.delete({ ...mine, id: b.id })
    await caller.documents.delete({ ...mine, id: document.id })

    await expect(caller.folders.undoMove({ ...mine, move: folderMove!.move })).resolves.toBeUndefined()
    await expect(
      caller.documents.undoMove({ ...mine, move: documentMove!.move })
    ).resolves.toBeUndefined()
  })
})

describe("undoing a move after a newer one", () => {
  it("leaves a folder where a later move put it", async () => {
    const { caller } = await setup()
    const a = await caller.folders.create({ ...mine, name: "A" })
    const b = await caller.folders.create({ ...mine, name: "B" })
    const c = await caller.folders.create({ ...mine, name: "C" })
    const f = await caller.folders.create({ ...mine, parentId: a.id, name: "F" })

    const first = await caller.folders.move({ ...mine, folderId: f.id, parentId: b.id })
    const second = await caller.folders.move({ ...mine, folderId: f.id, parentId: c.id })
    await caller.folders.undoMove({ ...mine, move: first!.move })

    const moved = (await caller.folders.byId({ ...mine, id: f.id }))?.folder
    expect(moved).toMatchObject({ parentId: c.id, sortKey: second!.move.expected.sortKey })

    await caller.folders.undoMove({ ...mine, move: second!.move })
    expect((await caller.folders.byId({ ...mine, id: f.id }))?.folder.parentId).toBe(b.id)
  })

  it("leaves a document where a later move put it, with its attachments", async () => {
    const { caller, repos, activityId, createDocumentFor, documentFolder } = await setup()
    const activityFolder = (await documentFolder(
      await createDocumentFor({ kind: "activity", id: activityId })
    ))!
    const b = await caller.folders.create({ ...mine, name: "B" })
    const c = await caller.folders.create({ ...mine, name: "C" })
    const document = await caller.documents.create({ ...mine, folderId: activityFolder })

    const first = await caller.documents.move({ ...mine, documentId: document.id, folderId: b.id })
    expect(first?.move.attachedOwner).toBe(`activity:${activityId}`)
    await caller.documents.move({ ...mine, documentId: document.id, folderId: c.id })
    await caller.documents.undoMove({ ...mine, move: first!.move })

    expect(await documentFolder(document.id)).toBe(c.id)
    expect(await repos.attachments.forDocument(document.id)).toMatchObject([
      { ownerKey: `activity:${activityId}` },
    ])
  })
})

describe("reserved folder ids", () => {
  it("refuses a folder that takes the root's id or is its own parent", async () => {
    const { caller } = await setup()
    await expect(
      caller.folders.create({ ...mine, id: ROOT_FOLDER_ID, name: "Bad" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid folder id." })
    await expect(
      caller.folders.create({ ...mine, id: "loop", parentId: "loop", name: "Loop" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid folder id." })
    expect((await caller.folders.list(mine)).some((row) => row.id === ROOT_FOLDER_ID)).toBe(false)
    expect(await caller.notebook.tree(mine)).toBeDefined()
  })
})

describe("deep folder trees", () => {
  it("hides every folder under a deleted root, however deep", async () => {
    const { caller } = await setup()
    let parentId: string = ROOT_FOLDER_ID
    const chain: string[] = []
    for (let depth = 0; depth < 66; depth++) {
      const folder = await caller.folders.create({ ...mine, parentId, name: `Level ${depth}` })
      chain.push(folder.id)
      parentId = folder.id
    }

    await caller.folders.delete({ ...mine, id: chain[0]! })

    const ids = (await caller.folders.list(mine)).map((folder) => folder.id)
    expect(ids).not.toContain(chain[chain.length - 1])
    expect(ids.some((id) => chain.includes(id))).toBe(false)
  })

  it("hides a child whose id holds a comma once its parent is deleted", async () => {
    const { caller } = await setup()
    await caller.folders.create({ ...mine, id: "parent-id", name: "Parent" })
    await caller.folders.create({ ...mine, id: "child,parent-id", parentId: "parent-id", name: "Child" })
    await caller.folders.create({ ...mine, id: "x,y", parentId: "child,parent-id", name: "Grandchild" })

    await caller.folders.delete({ ...mine, id: "parent-id" })

    const ids = (await caller.folders.list(mine)).map((folder) => folder.id)
    expect(ids).not.toContain("child,parent-id")
    expect(ids).not.toContain("x,y")
  })

  it("ends the walk over folder rows that form a cycle", async () => {
    const { caller, repos } = await setup()
    const a = await caller.folders.create({ ...mine, name: "A" })
    const b = await caller.folders.create({ ...mine, parentId: a.id, name: "B" })
    const kept = await caller.folders.create({ ...mine, name: "Kept" })
    await repos.folders.update(a.id, { parentId: b.id, updatedAt: parseUtc(now()) })

    const before = (await caller.folders.list(mine)).map((folder) => folder.id)
    expect(before).toEqual(expect.arrayContaining([a.id, b.id, kept.id]))

    await caller.folders.delete({ ...mine, id: a.id })
    const after = (await caller.folders.list(mine)).map((folder) => folder.id)
    expect(after).not.toContain(a.id)
    expect(after).not.toContain(b.id)
    expect(after).toContain(kept.id)
  })
})

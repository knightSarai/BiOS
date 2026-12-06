import { afterEach, describe, expect, it } from "vitest"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "@knight-os/editor-core"
import { base64ToBytes, bytesToBase64 } from "../content"
import { DEFAULT_DOCUMENT_ICON } from "../domain/stored-icon"
import { ROOT_FOLDER_ID } from "../domain/tree"
import { makeRepos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

type Caller = Awaited<ReturnType<typeof openDataCaller>>["caller"]

const docOwner = (id: string): ContentOwner => ({ kind: "document", id })

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  return { caller, repos: makeRepos(handle.db, WORKSPACES.mine) }
}

const loadDoc = async (caller: Caller, id: string) => {
  const loaded = await caller.content.load({ ...mine, owner: docOwner(id) })
  if (loaded.unchanged) throw new Error("expected content")
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
  return { ydoc, head: loaded.head }
}

const titleOf = (ydoc: Y.Doc) => {
  const title = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  return title instanceof Y.XmlElement ? title.toArray().map(String).join("") : null
}

const appendBody = async (caller: Caller, id: string, text: string, mentionId?: string) => {
  const { ydoc } = await loadDoc(caller, id)
  const before = Y.encodeStateVector(ydoc)
  ydoc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph")
    paragraph.insert(0, [new Y.XmlText(text)])
    if (mentionId) {
      const mention = new Y.XmlElement("mention")
      mention.setAttribute("targetKind", "document")
      mention.setAttribute("targetId", mentionId)
      paragraph.insert(1, [mention])
    }
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    fragment.insert(fragment.length, [paragraph])
  })
  return caller.content.append({
    ...mine,
    id: uuidV7(),
    owner: docOwner(id),
    update: bytesToBase64(Y.encodeStateAsUpdateV2(ydoc, before)),
  })
}

describe("documents.create", () => {
  it("creates an untitled document at the top of the notebook in the active workspace", async () => {
    const { caller } = await setup()

    const created = await caller.documents.create(mine)

    expect(created).toMatchObject({
      workspaceId: WORKSPACES.mine,
      title: "",
      folderId: ROOT_FOLDER_ID,
      icon: DEFAULT_DOCUMENT_ICON,
      excerpt: "",
      derivedFrom: null,
    })
    expect(await caller.documents.byId({ ...mine, id: created.id })).toEqual(created)
  })

  it("keeps a client id, and refuses one that is taken, even by a deleted document", async () => {
    const { caller } = await setup()
    const id = uuidV7()

    expect((await caller.documents.create({ ...mine, id })).id).toBe(id)
    await expect(caller.documents.create({ ...mine, id })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await caller.documents.delete({ ...mine, id })
    await expect(caller.documents.create({ ...mine, id })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it("seeds a given title into the body and records the head it came from", async () => {
    const { caller } = await setup()

    const created = await caller.documents.create({ ...mine, title: "  Boxing plan  " })

    expect(created.title).toBe("Boxing plan")
    const { ydoc, head } = await loadDoc(caller, created.id)
    expect(titleOf(ydoc)).toBe("Boxing plan")
    expect(created.derivedFrom).toBe(head)
  })

  it("refuses a folder that doesn't exist", async () => {
    const { caller } = await setup()

    await expect(
      caller.documents.create({ ...mine, folderId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("puts each new document after the last one in its folder", async () => {
    const { caller } = await setup()
    const folder = await caller.folders.create({ ...mine, name: "Knowledge" })

    const first = await caller.documents.create({ ...mine, folderId: folder.id })
    const second = await caller.documents.create({ ...mine, folderId: folder.id })

    expect(first.sortKey < second.sortKey).toBe(true)
  })
})

describe("documents.list", () => {
  it("lists the most recently edited document first", async () => {
    const { caller } = await setup()
    const first = await caller.documents.create(mine)
    const second = await caller.documents.create(mine)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await caller.documents.rename({ ...mine, id: first.id, title: "Boxing plan" })

    const rows = await caller.documents.list(mine)

    expect(rows.map((row) => row.id)).toEqual([first.id, second.id])
    expect(rows[0]?.title).toBe("Boxing plan")
  })

  it("never reads or changes another workspace's documents", async () => {
    const { caller } = await setup()
    const id = (await caller.documents.create(theirs)).id
    await caller.documents.create(mine)

    expect(await caller.documents.byId({ ...mine, id })).toBeNull()
    expect(await caller.documents.list(mine)).toHaveLength(1)
    expect(await caller.documents.rename({ ...mine, id, title: "Not mine" })).toBeNull()
    expect(await caller.documents.setIcon({ ...mine, id, icon: "🥊" })).toBeNull()
    expect(await caller.documents.delete({ ...mine, id })).toBeNull()
    expect(await caller.documents.duplicate({ ...mine, id })).toBeNull()
    expect(await caller.documents.byId({ ...theirs, id })).toMatchObject({
      title: "",
      icon: DEFAULT_DOCUMENT_ICON,
    })
  })
})

describe("documents.rename", () => {
  it("renames the row and the title in the body, trimming like the editor", async () => {
    const { caller } = await setup()
    const created = await caller.documents.create({ ...mine, title: "Draft" })

    const renamed = await caller.documents.rename({ ...mine, id: created.id, title: "  Final  " })

    expect(renamed?.title).toBe("Final")
    const { ydoc, head } = await loadDoc(caller, created.id)
    expect(titleOf(ydoc)).toBe("Final")
    expect(renamed?.derivedFrom).toBe(head)
    expect(renamed!.updatedAt >= created.updatedAt).toBe(true)
  })

  it("titles an untitled document's empty body", async () => {
    const { caller } = await setup()
    const created = await caller.documents.create(mine)

    await caller.documents.rename({ ...mine, id: created.id, title: "Notes" })

    expect(titleOf((await loadDoc(caller, created.id)).ydoc)).toBe("Notes")
  })
})

describe("documents.setIcon", () => {
  it("stores an emoji or icon and can clear it", async () => {
    const { caller } = await setup()
    const created = await caller.documents.create(mine)

    expect((await caller.documents.setIcon({ ...mine, id: created.id, icon: "🥊" }))?.icon).toBe("🥊")
    expect((await caller.documents.setIcon({ ...mine, id: created.id, icon: null }))?.icon).toBeNull()
  })
})

describe("documents.duplicate", () => {
  it("copies the body and mentions right after the source", async () => {
    const { caller, repos } = await setup()
    const target = await caller.documents.create({ ...mine, title: "Target" })
    const source = await caller.documents.create({ ...mine, title: "Plan" })
    const after = await caller.documents.create({ ...mine, title: "After" })
    await appendBody(caller, source.id, "Three rounds", target.id)
    await caller.documents.setIcon({ ...mine, id: source.id, icon: "🥊" })
    const fresh = (await caller.documents.byId({ ...mine, id: source.id }))!

    const copy = await caller.documents.duplicate({ ...mine, id: source.id })

    expect(copy).toMatchObject({
      title: "Plan",
      icon: "🥊",
      excerpt: "Three rounds",
      folderId: fresh.folderId,
    })
    expect(copy!.id).not.toBe(source.id)
    expect(fresh.sortKey < copy!.sortKey && copy!.sortKey < after.sortKey).toBe(true)
    const { ydoc, head } = await loadDoc(caller, copy!.id)
    expect(titleOf(ydoc)).toBe("Plan")
    expect(copy!.derivedFrom).toBe(head)
    expect(await repos.mentions.listForSource(`document:${copy!.id}`)).toMatchObject([
      { targetKey: `document:${target.id}` },
    ])
    const details = await caller.notebook.documentDetails({ ...mine, documentId: target.id })
    expect(details?.mentionedIn.map((source) => source.kind === "document" && source.document.id))
      .toEqual(expect.arrayContaining([source.id, copy!.id]))
  })

  it("keeps a client copy id, and refuses one that is taken", async () => {
    const { caller } = await setup()
    const source = await caller.documents.create({ ...mine, title: "Plan" })
    const copyId = uuidV7()

    expect((await caller.documents.duplicate({ ...mine, id: source.id, copyId }))?.id).toBe(copyId)
    await expect(
      caller.documents.duplicate({ ...mine, id: source.id, copyId })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })
})

describe("documents.delete and restore", () => {
  it("hides the document, its links and its mentions, and Undo brings them back", async () => {
    const { caller, repos } = await setup()
    const target = await caller.documents.create({ ...mine, title: "Target" })
    const source = await caller.documents.create({ ...mine, title: "Source" })
    await appendBody(caller, source.id, "See", target.id)
    await caller.notebook.attach({ ...mine, documentId: source.id, ownerKey: "goal:g1" })

    expect(await caller.documents.delete({ ...mine, id: source.id })).toEqual({ id: source.id })
    expect(await caller.documents.byId({ ...mine, id: source.id })).toBeNull()
    expect(await caller.documents.list(mine)).toHaveLength(1)
    expect(await repos.attachments.forDocument(source.id)).toEqual([])
    expect(await repos.mentions.backlinksTo(`document:${target.id}`)).toEqual([])
    expect(await caller.documents.delete({ ...mine, id: source.id })).toBeNull()

    expect(await caller.documents.restore({ ...mine, id: source.id })).toBe(true)
    expect((await caller.documents.byId({ ...mine, id: source.id }))?.title).toBe("Source")
    expect(await repos.attachments.forDocument(source.id)).toHaveLength(1)
    expect(await repos.mentions.backlinksTo(`document:${target.id}`)).toHaveLength(1)
    expect(await caller.documents.restore({ ...mine, id: source.id })).toBe(false)
  })

  it("gives a restored document a free sort key when its old one was taken", async () => {
    const { caller } = await setup()
    const first = await caller.documents.create({ ...mine, title: "First" })
    await caller.documents.delete({ ...mine, id: first.id })
    const second = await caller.documents.create({ ...mine, title: "Second" })
    expect(second.sortKey).toBe(first.sortKey)

    await caller.documents.restore({ ...mine, id: first.id })

    const [a, b] = await Promise.all([
      caller.documents.byId({ ...mine, id: first.id }),
      caller.documents.byId({ ...mine, id: second.id }),
    ])
    expect(a?.sortKey).not.toBe(b?.sortKey)
    expect(b!.sortKey < a!.sortKey).toBe(true)
  })

  it("won't restore another workspace's document or one that was never deleted", async () => {
    const { caller } = await setup()
    const theirsDoc = await caller.documents.create(theirs)
    await caller.documents.delete({ ...theirs, id: theirsDoc.id })
    const live = await caller.documents.create(mine)

    expect(await caller.documents.restore({ ...mine, id: theirsDoc.id })).toBe(false)
    expect(await caller.documents.restore({ ...mine, id: live.id })).toBe(false)
    expect(await caller.documents.byId({ ...theirs, id: theirsDoc.id })).toBeNull()
  })
})

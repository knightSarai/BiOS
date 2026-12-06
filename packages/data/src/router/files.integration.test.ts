import { afterEach, describe, expect, it } from "vitest"
import { addSeconds, now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { fileOwnerKeyOf, fileStorageKey, type FileOwner, type FileStatus } from "../domain/files"
import { makeRepos, type Repos } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }
const DAY = 24 * 60 * 60

const daysAgo = (days: number): UtcDatetime => addSeconds(parseUtc(now()), -days * DAY)

const insertFile = async (
  repos: Repos,
  workspaceId: string,
  options: { status?: FileStatus; createdAt?: UtcDatetime; orphanedAt?: UtcDatetime | null } = {}
) => {
  const id = uuidV7()
  const createdAt = options.createdAt ?? parseUtc(now())
  return repos.files.insert({
    id,
    storageKey: fileStorageKey(workspaceId, id),
    filename: "photo.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    status: options.status ?? "ready",
    width: 640,
    height: 480,
    uploadedByUserId: "user-1",
    orphanedAt: options.orphanedAt ?? null,
    createdAt,
    updatedAt: createdAt,
  })
}

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const theirRepos = makeRepos(handle.db, WORKSPACES.theirs)
  const area = await caller.areas.create({ ...mine, name: "Health", key: "HLT", color: "chart-2" })
  const [activity] = await caller.activities.createMany({
    ...mine,
    activities: [{ id: uuidV7(), areaId: area.id, title: "Book sparring", status: "todo" }],
  })
  const document = await caller.documents.create({ ...mine, title: "Fight plan" })
  const goal = await caller.goals.create({ ...mine, title: "Fight in spring" })
  const owners = {
    activity: { kind: "activity", id: activity!.id },
    document: { kind: "document", id: document.id },
    goal: { kind: "goal", id: goal.id },
    area: { kind: "area", id: area.id },
  } satisfies Record<string, FileOwner>
  return {
    caller,
    repos,
    theirRepos,
    owners,
    file: (options?: Parameters<typeof insertFile>[2]) =>
      insertFile(repos, WORKSPACES.mine, options),
    theirFile: (options?: Parameters<typeof insertFile>[2]) =>
      insertFile(theirRepos, WORKSPACES.theirs, options),
  }
}

const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort()

describe("files.get and files.byIds", () => {
  it("returns ready files and hides pending and deleted ones", async () => {
    const { caller, file } = await setup()
    const ready = await file()
    const pending = await file({ status: "pending" })
    const deleted = await file()
    await caller.files.delete({ ...mine, id: deleted.id })

    expect(await caller.files.get({ ...mine, id: ready.id })).toEqual(ready)
    expect(await caller.files.get({ ...mine, id: pending.id })).toBeNull()
    expect(await caller.files.get({ ...mine, id: deleted.id })).toBeNull()
    expect(
      await caller.files.byIds({ ...mine, ids: [ready.id, pending.id, deleted.id, "missing"] })
    ).toEqual([ready])
    expect(await caller.files.byIds({ ...mine, ids: [] })).toEqual([])
  })

  it("marks a pending file ready with verified metadata", async () => {
    const { caller, repos, file } = await setup()
    const pending = await file({ status: "pending", orphanedAt: daysAgo(1) })
    const updatedAt = parseUtc(now())

    const ready = await repos.files.markReady(pending.id, {
      mimeType: "image/webp",
      sizeBytes: 2048,
      width: 10,
      height: 20,
      thumbhash: "abc",
      updatedAt,
    })

    expect(ready).toMatchObject({
      status: "ready",
      mimeType: "image/webp",
      sizeBytes: 2048,
      width: 10,
      height: 20,
      thumbhash: "abc",
      orphanedAt: null,
      updatedAt,
    })
    expect(await caller.files.get({ ...mine, id: pending.id })).toEqual(ready)
    expect(
      await repos.files.markReady(pending.id, { mimeType: "image/png", sizeBytes: 1, updatedAt })
    ).toBeNull()
  })

  it("refuses to attach a pending file", async () => {
    const { caller, owners, file } = await setup()
    const pending = await file({ status: "pending" })
    const ownerKey = fileOwnerKeyOf(owners.goal)

    expect(await caller.files.attach({ ...mine, fileId: pending.id, ownerKey })).toBe(false)
    expect(await caller.files.forOwner({ ...mine, ownerKey })).toEqual([])
  })
})

describe("attachment trays", () => {
  for (const kind of ["activity", "document", "goal", "area"] as const) {
    it(`attaches, reorders and detaches files on the ${kind}`, async () => {
      const { caller, owners, file } = await setup()
      const ownerKey = fileOwnerKeyOf(owners[kind])
      const [a, b, c] = [await file(), await file(), await file()]

      for (const each of [a, b, c]) {
        expect(await caller.files.attach({ ...mine, fileId: each.id, ownerKey })).toBe(true)
      }
      expect(await caller.files.attach({ ...mine, fileId: a.id, ownerKey })).toBe(false)

      const listed = await caller.files.forOwner({ ...mine, ownerKey })
      expect(listed.map(({ file: row }) => row.id)).toEqual([a.id, b.id, c.id])
      expect(listed.every(({ link }) => link.ownerKey === ownerKey)).toBe(true)

      const reordered = await caller.files.reorderForOwner({
        ...mine,
        ownerKey,
        fileIds: [c.id, "missing", a.id, c.id],
      })
      expect(reordered.map(({ file: row }) => row.id)).toEqual([c.id, a.id, b.id])
      expect(
        (await caller.files.forOwner({ ...mine, ownerKey })).map(({ file: row }) => row.id)
      ).toEqual([c.id, a.id, b.id])

      expect(await caller.files.detach({ ...mine, fileId: a.id, ownerKey })).toBe(true)
      expect(await caller.files.detach({ ...mine, fileId: a.id, ownerKey })).toBe(false)
      expect(
        (await caller.files.forOwner({ ...mine, ownerKey })).map(({ file: row }) => row.id)
      ).toEqual([c.id, b.id])

      const d = await file()
      await caller.files.attach({ ...mine, fileId: d.id, ownerKey })
      expect(
        (await caller.files.forOwner({ ...mine, ownerKey })).map(({ file: row }) => row.id)
      ).toEqual([c.id, b.id, d.id])
    })
  }

  it("rejects owner keys of unknown kinds", async () => {
    const { caller, file } = await setup()
    const { id } = await file()

    await expect(
      caller.files.attach({ ...mine, fileId: id, ownerKey: "folder:1" as never })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("clears a file's orphan stamp when it is attached again", async () => {
    const { caller, repos, owners, file } = await setup()
    const orphan = await file({ orphanedAt: daysAgo(3) })

    await caller.files.attach({ ...mine, fileId: orphan.id, ownerKey: fileOwnerKeyOf(owners.area) })

    expect((await repos.files.byId(orphan.id))?.orphanedAt).toBeNull()
  })
})

describe("files.delete and files.restore", () => {
  it("hides a deleted file and brings it back with its tray links on Undo", async () => {
    const { caller, repos, owners, file } = await setup()
    const ownerKey = fileOwnerKeyOf(owners.goal)
    const [a, b] = [await file(), await file()]
    await caller.files.attach({ ...mine, fileId: a.id, ownerKey })
    await caller.files.attach({ ...mine, fileId: b.id, ownerKey })
    const before = await caller.files.forOwner({ ...mine, ownerKey })

    expect(await caller.files.delete({ ...mine, id: a.id })).toBe(true)
    expect(await caller.files.delete({ ...mine, id: a.id })).toBe(false)
    expect(await repos.deletions.has(deletionKey("file", a.id))).toBe(true)
    expect(
      (await caller.files.forOwner({ ...mine, ownerKey })).map(({ file: row }) => row.id)
    ).toEqual([b.id])
    expect(await repos.fileLinks.forFile(a.id)).toHaveLength(1)

    expect(await caller.files.restore({ ...mine, id: a.id })).toBe(true)
    expect(await caller.files.restore({ ...mine, id: a.id })).toBe(false)
    expect(await caller.files.forOwner({ ...mine, ownerKey })).toEqual(before)
  })

  it("does nothing for a file that does not exist", async () => {
    const { caller } = await setup()

    expect(await caller.files.delete({ ...mine, id: "missing" })).toBe(false)
    expect(await caller.files.restore({ ...mine, id: "missing" })).toBe(false)
  })
})

describe("file refs", () => {
  it("replaces a source's refs, dedupes by file and reports whether anything changed", async () => {
    const { repos, owners, file } = await setup()
    const sourceKey = fileOwnerKeyOf(owners.document) as `document:${string}`
    const [a, b] = [await file(), await file()]

    expect(
      await repos.fileRefs.replaceForSource(sourceKey, [
        { fileId: a.id, blockId: "blk-1" },
        { fileId: b.id, blockId: "blk-2" },
        { fileId: a.id, blockId: "blk-3" },
      ])
    ).toBe(true)
    const stored = await repos.fileRefs.listForSource(sourceKey)
    expect(Object.fromEntries(stored.map((row) => [row.fileId, row.blockId]))).toEqual({
      [a.id]: "blk-3",
      [b.id]: "blk-2",
    })
    expect(
      await repos.fileRefs.replaceForSource(sourceKey, [
        { fileId: b.id, blockId: "blk-2" },
        { fileId: a.id, blockId: "blk-3" },
      ])
    ).toBe(false)
    expect(
      await repos.fileRefs.replaceForSource(sourceKey, [{ fileId: b.id, blockId: null }])
    ).toBe(true)
    expect((await repos.fileRefs.listForSource(sourceKey)).map((row) => row.fileId)).toEqual([b.id])
    expect(await repos.fileRefs.replaceForSource(sourceKey, [])).toBe(true)
    expect(await repos.fileRefs.listForSource(sourceKey)).toEqual([])
  })

  it("hides backlinks from deleted documents and activities until they are restored", async () => {
    const { caller, repos, owners, file } = await setup()
    const shared = await file()
    const documentKey = `document:${owners.document.id}` as const
    const activityKey = `activity:${owners.activity.id}` as const
    await repos.fileRefs.replaceForSource(documentKey, [{ fileId: shared.id, blockId: "b1" }])
    await repos.fileRefs.replaceForSource(activityKey, [{ fileId: shared.id, blockId: "b2" }])

    const sources = async () =>
      (await repos.fileRefs.backlinksTo(shared.id)).map((row) => row.sourceKey).sort()

    expect(await sources()).toEqual([activityKey, documentKey].sort())

    await caller.documents.delete({ ...mine, id: owners.document.id })
    expect(await sources()).toEqual([activityKey])

    await caller.activities.delete({ ...mine, id: owners.activity.id })
    expect(await sources()).toEqual([])

    await caller.documents.restore({ ...mine, id: owners.document.id })
    await caller.activities.restore({ ...mine, id: owners.activity.id })
    expect(await sources()).toEqual([activityKey, documentKey].sort())
  })
})

describe("garbage collection queries", () => {
  it("lists pending uploads older than the cutoff", async () => {
    const { repos, file } = await setup()
    const stale = await file({ status: "pending", createdAt: daysAgo(2) })
    await file({ status: "pending" })
    await file({ createdAt: daysAgo(2) })

    expect(idsOf(await repos.files.listExpiredPending(daysAgo(1)))).toEqual([stale.id])
  })

  it("finds unreferenced ready files and un-orphans them when Undo restores one", async () => {
    const { caller, repos, owners, file } = await setup()
    const onDeletedGoal = await file()
    const inDeletedDocument = await file()
    const onDeletedArea = await file()
    const onLiveArea = await file()
    const inLiveActivity = await file()
    const unreferenced = await file()
    await file({ orphanedAt: daysAgo(1) })
    await file({ status: "pending" })
    const deletedFile = await file()
    await caller.files.delete({ ...mine, id: deletedFile.id })

    await caller.files.attach({
      ...mine,
      fileId: onDeletedGoal.id,
      ownerKey: fileOwnerKeyOf(owners.goal),
    })
    await caller.files.attach({
      ...mine,
      fileId: onDeletedArea.id,
      ownerKey: "area:gone-area",
    })
    await caller.files.attach({
      ...mine,
      fileId: onLiveArea.id,
      ownerKey: fileOwnerKeyOf(owners.area),
    })
    await repos.fileRefs.replaceForSource(`document:${owners.document.id}`, [
      { fileId: inDeletedDocument.id, blockId: null },
    ])
    await repos.fileRefs.replaceForSource(`activity:${owners.activity.id}`, [
      { fileId: inLiveActivity.id, blockId: null },
    ])
    await caller.goals.delete({ ...mine, id: owners.goal.id })
    await caller.documents.delete({ ...mine, id: owners.document.id })

    const unreferencedIds = idsOf(await repos.files.listUnreferencedReady())
    expect(unreferencedIds).toEqual(
      [onDeletedGoal.id, inDeletedDocument.id, onDeletedArea.id, unreferenced.id].sort()
    )
    expect(await repos.files.listReferencedOrphans()).toEqual([])

    expect(await repos.files.setOrphanedAt(unreferencedIds, parseUtc(now()))).toBe(4)
    expect(await repos.files.setOrphanedAt(unreferencedIds, parseUtc(now()))).toBe(0)
    expect(await repos.files.listUnreferencedReady()).toEqual([])

    await caller.goals.restore({ ...mine, id: owners.goal.id })
    expect(idsOf(await repos.files.listReferencedOrphans())).toEqual([onDeletedGoal.id])

    await caller.documents.restore({ ...mine, id: owners.document.id })
    const referenced = idsOf(await repos.files.listReferencedOrphans())
    expect(referenced).toEqual([onDeletedGoal.id, inDeletedDocument.id].sort())

    expect(await repos.files.clearOrphanedAt(referenced)).toBe(2)
    expect(await repos.files.clearOrphanedAt(referenced)).toBe(0)
    expect(await repos.files.listReferencedOrphans()).toEqual([])
  })

  it("counts an area owner as gone once the area carries a deletion marker", async () => {
    const { caller, repos, owners, file } = await setup()
    const onArea = await file()
    await caller.files.attach({ ...mine, fileId: onArea.id, ownerKey: fileOwnerKeyOf(owners.area) })
    expect(await repos.files.listUnreferencedReady()).toEqual([])

    await repos.deletions.mark(deletionKey("area", owners.area.id), parseUtc(now()))

    expect(idsOf(await repos.files.listUnreferencedReady())).toEqual([onArea.id])
  })

  it("lists files orphaned or deleted longer than the grace window and purges them", async () => {
    const { caller, repos, owners, file } = await setup()
    const longOrphaned = await file({ orphanedAt: daysAgo(31) })
    const revivedOrphan = await file({ orphanedAt: daysAgo(31) })
    await file({ orphanedAt: daysAgo(10) })
    const longDeleted = await file()
    const recentlyDeleted = await file()
    await file()
    await caller.files.attach({
      ...mine,
      fileId: longDeleted.id,
      ownerKey: fileOwnerKeyOf(owners.activity),
    })
    await repos.deletions.mark(deletionKey("file", longDeleted.id), daysAgo(31))
    await caller.files.delete({ ...mine, id: recentlyDeleted.id })
    await repos.fileRefs.replaceForSource(`document:${owners.document.id}`, [
      { fileId: longOrphaned.id, blockId: null },
    ])
    await caller.documents.delete({ ...mine, id: owners.document.id })
    await repos.fileRefs.replaceForSource(`activity:${owners.activity.id}`, [
      { fileId: revivedOrphan.id, blockId: null },
    ])

    const purgeable = idsOf(await repos.files.listPurgeable(daysAgo(30)))
    expect(purgeable).toEqual([longOrphaned.id, longDeleted.id].sort())

    expect(await repos.fileLinks.deleteAllForFiles(purgeable)).toBe(1)
    expect(await repos.fileRefs.deleteAllForFiles(purgeable)).toBe(1)
    expect(await repos.files.hardDelete(purgeable)).toBe(2)

    expect(await repos.files.byIdIncludingDeleted(longDeleted.id)).toBeNull()
    expect(await repos.deletions.has(deletionKey("file", longDeleted.id))).toBe(false)
    expect(await repos.files.listPurgeable(daysAgo(30))).toEqual([])
    expect(await repos.files.byIdIncludingDeleted(recentlyDeleted.id)).not.toBeNull()
    expect(await repos.files.byIdIncludingDeleted(revivedOrphan.id)).not.toBeNull()
  })
})

describe("workspace isolation", () => {
  it("never reads, links or deletes another workspace's files", async () => {
    const { caller, repos, theirRepos, owners, theirFile } = await setup()
    const foreign = await theirFile()
    const ownerKey = fileOwnerKeyOf(owners.goal)

    expect(await caller.files.get({ ...mine, id: foreign.id })).toBeNull()
    expect(await caller.files.byIds({ ...mine, ids: [foreign.id] })).toEqual([])
    expect(await caller.files.attach({ ...mine, fileId: foreign.id, ownerKey })).toBe(false)
    expect(await caller.files.delete({ ...mine, id: foreign.id })).toBe(false)
    expect(await caller.files.restore({ ...mine, id: foreign.id })).toBe(false)
    expect(await repos.files.byIdIncludingDeleted(foreign.id)).toBeNull()
    expect(await repos.files.setOrphanedAt([foreign.id], parseUtc(now()))).toBe(0)
    expect(await repos.files.hardDelete([foreign.id])).toBe(0)
    expect(await caller.files.get({ ...theirs, id: foreign.id })).toEqual(foreign)
    expect(await theirRepos.files.byId(foreign.id)).toEqual(foreign)
  })

  it("keeps GC queries and references inside their own workspace", async () => {
    const { caller, repos, theirRepos, owners, file, theirFile } = await setup()
    const mineFile = await file()
    const foreign = await theirFile({ status: "pending", createdAt: daysAgo(2) })
    const foreignOrphan = await theirFile({ orphanedAt: daysAgo(40) })
    await caller.files.attach({
      ...mine,
      fileId: mineFile.id,
      ownerKey: fileOwnerKeyOf(owners.goal),
    })

    await theirRepos.fileLinks.attach(mineFile.id, "goal:their-goal", "V", parseUtc(now()))
    await theirRepos.fileRefs.replaceForSource(`document:${owners.document.id}`, [
      { fileId: mineFile.id, blockId: null },
    ])
    expect(await repos.fileRefs.backlinksTo(mineFile.id)).toEqual([])
    expect(await theirRepos.fileRefs.backlinksTo(mineFile.id)).toEqual([])
    expect(
      (await caller.files.forOwner({ ...theirs, ownerKey: "goal:their-goal" })).length
    ).toBe(0)

    expect(await repos.files.listExpiredPending(daysAgo(1))).toEqual([])
    expect(idsOf(await theirRepos.files.listExpiredPending(daysAgo(1)))).toEqual([foreign.id])
    expect(await repos.files.listPurgeable(daysAgo(30))).toEqual([])
    expect(idsOf(await theirRepos.files.listPurgeable(daysAgo(30)))).toEqual([foreignOrphan.id])
    expect(await repos.files.listUnreferencedReady()).toEqual([])

    await caller.goals.delete({ ...mine, id: owners.goal.id })
    expect(idsOf(await repos.files.listUnreferencedReady())).toEqual([mineFile.id])
    expect(await theirRepos.files.listUnreferencedReady()).toEqual([])
  })
})

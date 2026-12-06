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
  it("returns ready and pending files and hides deleted and purging ones", async () => {
    const { caller, file } = await setup()
    const ready = await file()
    const pending = await file({ status: "pending" })
    const purging = await file({ status: "purging" })
    const deleted = await file()
    await caller.files.delete({ ...mine, id: deleted.id })

    expect(await caller.files.get({ ...mine, id: ready.id })).toEqual(ready)
    expect(await caller.files.get({ ...mine, id: pending.id })).toEqual(pending)
    expect(await caller.files.get({ ...mine, id: purging.id })).toBeNull()
    expect(await caller.files.get({ ...mine, id: deleted.id })).toBeNull()
    expect(
      idsOf(
        await caller.files.byIds({
          ...mine,
          ids: [ready.id, pending.id, purging.id, deleted.id, "missing"],
        })
      )
    ).toEqual(idsOf([ready, pending]))
    expect(await caller.files.byIds({ ...mine, ids: [] })).toEqual([])
  })

  it("reads more ids than one statement can bind", async () => {
    const { caller, file } = await setup()
    const rows = []
    for (let index = 0; index < 150; index += 1) rows.push(await file())

    expect(
      idsOf(await caller.files.byIds({ ...mine, ids: rows.map((row) => row.id) }))
    ).toEqual(idsOf(rows))
  })

  it("treats a purging file as gone for every write", async () => {
    const { caller, repos, owners, file } = await setup()
    const purging = await file({ status: "purging" })
    const ownerKey = fileOwnerKeyOf(owners.goal)

    expect(await caller.files.attach({ ...mine, fileId: purging.id, ownerKey })).toBe(false)
    expect(await caller.files.delete({ ...mine, id: purging.id })).toBe(false)
    expect(await caller.files.restore({ ...mine, id: purging.id })).toBe(false)
    expect(
      await repos.files.markReady(purging.id, purging.storageKey, {
        mimeType: "image/png",
        sizeBytes: 1,
        updatedAt: parseUtc(now()),
      })
    ).toBeNull()
    expect(await repos.files.byIdIncludingDeleted(purging.id)).toBeNull()
    expect(await repos.files.existsIncludingDeleted(purging.id)).toBe(true)
  })

  it("marks a pending file ready with verified metadata", async () => {
    const { caller, repos, file } = await setup()
    const pending = await file({ status: "pending", orphanedAt: daysAgo(1) })
    const updatedAt = parseUtc(now())

    expect(
      await repos.files.markReady(pending.id, `${pending.storageKey}-other`, {
        mimeType: "image/png",
        sizeBytes: 1,
        updatedAt,
      })
    ).toBeNull()
    const ready = await repos.files.markReady(pending.id, pending.storageKey, {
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
      await repos.files.markReady(pending.id, pending.storageKey, {
        mimeType: "image/png",
        sizeBytes: 1,
        updatedAt,
      })
    ).toBeNull()
    expect(await repos.files.byIdReadyForKey(pending.id, pending.storageKey)).toEqual(ready)
    expect(await repos.files.byIdReadyForKey(pending.id, `${pending.storageKey}-other`)).toBeNull()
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

  it("refuses to attach to an owner that is missing or deleted", async () => {
    const { caller, owners, file } = await setup()
    const { id } = await file()

    expect(await caller.files.attach({ ...mine, fileId: id, ownerKey: "goal:missing" })).toBe(false)
    await caller.goals.delete({ ...mine, id: owners.goal.id })
    const goalKey = fileOwnerKeyOf(owners.goal)
    expect(await caller.files.attach({ ...mine, fileId: id, ownerKey: goalKey })).toBe(false)
    await caller.goals.restore({ ...mine, id: owners.goal.id })
    expect(await caller.files.attach({ ...mine, fileId: id, ownerKey: goalKey })).toBe(true)
  })

  it("tells a tray which files another owner or a body still shows", async () => {
    const { caller, repos, owners, file } = await setup()
    const goalKey = fileOwnerKeyOf(owners.goal)
    const [onlyHere, linkedElsewhere, inBody, onDeletedOwner] = [
      await file(),
      await file(),
      await file(),
      await file(),
    ]
    for (const each of [onlyHere, linkedElsewhere, inBody, onDeletedOwner]) {
      await caller.files.attach({ ...mine, fileId: each.id, ownerKey: goalKey })
    }
    await caller.files.attach({
      ...mine,
      fileId: linkedElsewhere.id,
      ownerKey: fileOwnerKeyOf(owners.area),
    })
    await repos.fileRefs.replaceForSource(`document:${owners.document.id}`, [
      { fileId: inBody.id, blockId: null },
    ])
    await caller.files.attach({
      ...mine,
      fileId: onDeletedOwner.id,
      ownerKey: fileOwnerKeyOf(owners.activity),
    })
    await caller.activities.delete({ ...mine, id: owners.activity.id })

    const usage = Object.fromEntries(
      (await caller.files.forOwner({ ...mine, ownerKey: goalKey })).map((row) => [
        row.file.id,
        row.usedElsewhere,
      ])
    )
    expect(usage).toEqual({
      [onlyHere.id]: false,
      [linkedElsewhere.id]: true,
      [inBody.id]: true,
      [onDeletedOwner.id]: false,
    })
  })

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

  it("refuses a tray delete once the file is embedded or linked anywhere else", async () => {
    const { caller, repos, owners, file } = await setup()
    const goalKey = fileOwnerKeyOf(owners.goal)
    const [embedded, linked, alone, deadRef] = [await file(), await file(), await file(), await file()]
    for (const row of [embedded, linked, alone, deadRef]) {
      await caller.files.attach({ ...mine, fileId: row.id, ownerKey: goalKey })
    }
    await repos.fileRefs.replaceForSource(`document:${owners.document.id}`, [
      { fileId: embedded.id, blockId: "b-1" },
    ])
    await caller.files.attach({
      ...mine,
      fileId: linked.id,
      ownerKey: fileOwnerKeyOf(owners.area),
    })
    await repos.fileRefs.replaceForSource("activity:gone-activity", [
      { fileId: deadRef.id, blockId: null },
    ])

    for (const row of [embedded, linked]) {
      await expect(
        caller.files.delete({ ...mine, id: row.id, onlyOwnerKey: goalKey })
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(await repos.deletions.has(deletionKey("file", row.id))).toBe(false)
    }
    expect(await caller.files.delete({ ...mine, id: alone.id, onlyOwnerKey: goalKey })).toBe(true)
    expect(await caller.files.delete({ ...mine, id: deadRef.id, onlyOwnerKey: goalKey })).toBe(
      true
    )
    expect(await caller.files.delete({ ...mine, id: embedded.id })).toBe(true)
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

describe("garbage collection claims", () => {
  it("claims pending uploads untouched since the cutoff, once", async () => {
    const { repos, file } = await setup()
    const stale = await file({ status: "pending", createdAt: daysAgo(2) })
    const fresh = await file({ status: "pending" })
    await file({ createdAt: daysAgo(2) })

    expect(await repos.files.claimExpiredPending(daysAgo(1), parseUtc(now()), 100)).toEqual([
      stale.id,
    ])
    expect(await repos.files.claimExpiredPending(daysAgo(1), parseUtc(now()), 100)).toEqual([])
    expect(await repos.files.byId(stale.id)).toBeNull()
    expect((await repos.files.byId(fresh.id))?.status).toBe("pending")
  })

  it("claims at most one batch per call", async () => {
    const { repos, file } = await setup()
    const stale = [
      await file({ status: "pending", createdAt: daysAgo(2) }),
      await file({ status: "pending", createdAt: daysAgo(2) }),
      await file({ status: "pending", createdAt: daysAgo(2) }),
    ]
    const orphans = [await file({ orphanedAt: daysAgo(40) }), await file({ orphanedAt: daysAgo(40) })]
    const current = parseUtc(now())

    expect((await repos.files.claimExpiredPending(daysAgo(1), current, 2)).sort()).toEqual(
      idsOf(stale).slice(0, 2)
    )
    expect(await repos.files.claimExpiredPending(daysAgo(1), current, 2)).toEqual(
      idsOf(stale).slice(2)
    )
    expect(await repos.files.claimPurgeable(daysAgo(30), current, 1)).toEqual(
      idsOf(orphans).slice(0, 1)
    )
    expect(await repos.files.claimPurgeable(daysAgo(30), current, 1)).toEqual(
      idsOf(orphans).slice(1)
    )
    expect(await repos.files.claimPurgeable(daysAgo(30), current, 1)).toEqual([])
  })

  it("hard-deletes only a purging row whose storage key and claim time still match", async () => {
    const { repos, file } = await setup()
    const claimed = await file({ status: "purging" })
    await repos.deletions.mark(deletionKey("file", claimed.id), parseUtc(now()))

    expect(
      await repos.files.hardDeletePurging([
        { ...claimed, storageKey: `${claimed.storageKey}x` },
        { ...claimed, updatedAt: daysAgo(3650) },
      ])
    ).toEqual([])
    expect(await repos.files.existsIncludingDeleted(claimed.id)).toBe(true)
    expect(await repos.deletions.has(deletionKey("file", claimed.id))).toBe(true)

    expect(await repos.files.hardDeletePurging([claimed])).toEqual([claimed.id])
    expect(await repos.files.existsIncludingDeleted(claimed.id)).toBe(false)
    expect(await repos.deletions.has(deletionKey("file", claimed.id))).toBe(false)
  })

  it("marks unreferenced ready files and un-orphans them when Undo restores an owner", async () => {
    const { caller, repos, owners, file } = await setup()
    const onDeletedGoal = await file()
    const inDeletedDocument = await file()
    const onDeletedArea = await file()
    const onLiveArea = await file()
    const inLiveActivity = await file()
    const unreferenced = await file()
    await file({ orphanedAt: daysAgo(1) })
    await file({ status: "pending" })
    await file({ status: "purging" })
    const deletedFile = await file()
    await caller.files.delete({ ...mine, id: deletedFile.id })

    await caller.files.attach({
      ...mine,
      fileId: onDeletedGoal.id,
      ownerKey: fileOwnerKeyOf(owners.goal),
    })
    await repos.fileLinks.attach(onDeletedArea.id, "area:gone-area", "V", parseUtc(now()))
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

    const orphanedIds = async () => {
      const ids = [
        onDeletedGoal,
        inDeletedDocument,
        onDeletedArea,
        onLiveArea,
        inLiveActivity,
        unreferenced,
      ].map((row) => row.id)
      const rows = await repos.files.listLiveByIds(ids)
      return idsOf(rows.filter((row) => row.orphanedAt !== null))
    }

    expect(await repos.files.clearReferencedOrphans()).toBe(0)
    expect(await repos.files.markUnreferencedOrphans(parseUtc(now()))).toBe(4)
    expect(await repos.files.markUnreferencedOrphans(parseUtc(now()))).toBe(0)
    expect(await orphanedIds()).toEqual(
      idsOf([onDeletedGoal, inDeletedDocument, onDeletedArea, unreferenced])
    )

    await caller.goals.restore({ ...mine, id: owners.goal.id })
    await caller.documents.restore({ ...mine, id: owners.document.id })
    expect(await repos.files.clearReferencedOrphans()).toBe(2)
    expect(await repos.files.clearReferencedOrphans()).toBe(0)
    expect(await orphanedIds()).toEqual(idsOf([onDeletedArea, unreferenced]))
  })

  it("counts an area owner as gone once the area carries a deletion marker", async () => {
    const { caller, repos, owners, file } = await setup()
    const onArea = await file()
    await caller.files.attach({ ...mine, fileId: onArea.id, ownerKey: fileOwnerKeyOf(owners.area) })
    expect(await repos.files.markUnreferencedOrphans(parseUtc(now()))).toBe(0)

    await repos.deletions.mark(deletionKey("area", owners.area.id), parseUtc(now()))

    expect(await repos.files.markUnreferencedOrphans(parseUtc(now()))).toBe(1)
    expect((await repos.files.byId(onArea.id))?.orphanedAt).not.toBeNull()
  })

  it("claims files orphaned or deleted past the grace window and purges only claimed rows", async () => {
    const { caller, repos, owners, file } = await setup()
    const longOrphaned = await file({ orphanedAt: daysAgo(31) })
    const revivedOrphan = await file({ orphanedAt: daysAgo(31) })
    await file({ orphanedAt: daysAgo(10) })
    const longDeleted = await file()
    const recentlyDeleted = await file()
    const untouched = await file()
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

    const claimed = (await repos.files.claimPurgeable(daysAgo(30), parseUtc(now()), 100)).sort()
    expect(claimed).toEqual(idsOf([longOrphaned, longDeleted]))
    expect(await repos.files.claimPurgeable(daysAgo(30), parseUtc(now()), 100)).toEqual([])
    const purging = await repos.files.listPurging(null, 100)
    expect(idsOf(purging)).toEqual(claimed)

    expect(await repos.files.hardDeletePurging([longOrphaned, longDeleted])).toEqual([])
    const removed = await repos.files.hardDeletePurging([...purging, untouched])
    expect([...removed].sort()).toEqual(claimed)
    expect(await repos.fileLinks.deleteAllForFiles(removed)).toBe(1)
    expect(await repos.fileRefs.deleteAllForFiles(removed)).toBe(1)

    expect(await repos.files.existsIncludingDeleted(longDeleted.id)).toBe(false)
    expect(await repos.deletions.has(deletionKey("file", longDeleted.id))).toBe(false)
    expect(await repos.files.listPurging(null, 100)).toEqual([])
    expect(await repos.files.byIdIncludingDeleted(recentlyDeleted.id)).not.toBeNull()
    expect(await repos.files.byIdIncludingDeleted(revivedOrphan.id)).not.toBeNull()
    expect(await repos.files.byId(untouched.id)).not.toBeNull()
  })

  it("pages through purging rows by id", async () => {
    const { repos, file } = await setup()
    const rows = [await file({ status: "purging" }), await file({ status: "purging" })]
    const [first, second] = idsOf(rows)

    expect(idsOf(await repos.files.listPurging(null, 1))).toEqual([first])
    expect(idsOf(await repos.files.listPurging(first!, 1))).toEqual([second])
    expect(await repos.files.listPurging(second!, 1)).toEqual([])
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
    expect(await repos.files.clearOrphanedAt([foreign.id])).toBe(0)
    expect(await repos.files.hardDeletePurging([foreign])).toEqual([])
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

    const current = parseUtc(now())
    expect(await repos.files.claimExpiredPending(daysAgo(1), current, 100)).toEqual([])
    expect(await repos.files.claimPurgeable(daysAgo(30), current, 100)).toEqual([])
    expect(await repos.files.markUnreferencedOrphans(current)).toBe(0)
    expect(await theirRepos.files.claimExpiredPending(daysAgo(1), current, 100)).toEqual([
      foreign.id,
    ])
    expect(await theirRepos.files.claimPurgeable(daysAgo(30), current, 100)).toEqual([
      foreignOrphan.id,
    ])
    expect(await repos.files.listPurging(null, 100)).toEqual([])
    expect(await repos.files.hardDeletePurging([foreign, foreignOrphan])).toEqual([])

    await caller.goals.delete({ ...mine, id: owners.goal.id })
    expect(await theirRepos.files.markUnreferencedOrphans(current)).toBe(0)
    expect(await repos.files.markUnreferencedOrphans(current)).toBe(1)
  })
})

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { auth } from "@knight-os/auth"
import { createWorkspaceForOwner } from "@knight-os/auth/services"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { NotFoundError } from "@knight-os/core/errors"
import { fileStorageKey, makeRepos, uuidV7, type FileRow } from "@knight-os/data"
import { createDataCaller } from "@knight-os/data/router"
import { createTestUser, sessionHeaders } from "#db/test-users"
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import {
  type BlobStore,
  canAccessFile,
  createLocalBlobStore,
  finalizeUpload,
  prepareUpload,
  receiveLocalUpload,
  runWorkspaceFileGc,
  verifyLocalUploadToken,
  verifyMediaToken,
} from "#services"
import { createTRPCContext } from "#trpc/context"
import { createDataContext } from "#trpc/data-context"
import { createCallerFactory } from "#trpc/init"
import { appRouter } from "#trpc/router"

const createCaller = createCallerFactory(appRouter)

const SECRET_FOR_UPLOADS = "files-router-test-secret"
const DAY = 24 * 60 * 60

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const unique = () => crypto.randomUUID().slice(0, 8)

const setup = async (label: string, role: "admin" | "user" = "user") => {
  const suffix = unique()
  const user = await createTestUser(`${label}-${suffix}@example.test`, role)
  const workspace = await createWorkspaceForOwner({
    name: `${label} ${suffix}`,
    slug: `${label}-${suffix}`,
    ownerId: user.id,
  })
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  cleanups.push(() => registry.closeAll())
  const blobStore = createLocalBlobStore({
    dir: join(mkdtempSync(join(tmpdir(), "knight-os-blobs-")), "blobs"),
    secret: SECRET_FOR_UPLOADS,
  })

  const headers = await sessionHeaders(user.email)
  const session = await auth.api.getSession({ headers })
  if (!session) throw new Error(`No session for ${user.email}`)
  const caller = createCaller(
    createTRPCContext({
      headers,
      session: session.session,
      user: session.user,
      workspaceRegistry: registry,
      blobStore,
    })
  )
  const dataContext = createDataContext({
    user: session.user,
    session: session.session,
    registry,
  })
  cleanups.push(() => dataContext.release())
  const data = createDataCaller(dataContext)

  const withRepos = async <T>(fn: (repos: ReturnType<typeof makeRepos>) => Promise<T>) => {
    const { database, release } = await registry.acquire(workspace.id)
    try {
      return await fn(makeRepos(database.db, workspace.id))
    } finally {
      release()
    }
  }

  return { user, workspace, registry, blobStore, caller, data, withRepos, headers, session }
}

type World = Awaited<ReturnType<typeof setup>>

const PNG_640x480 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2,
  0x80, 0, 0, 1, 0xe0, 8, 6, 0, 0, 0, 0, 0, 0, 0,
])

const putUpload = async (world: World, uploadUrl: string, body: Uint8Array) => {
  const payload = verifyLocalUploadToken(uploadUrl.split("/").at(-1)!, SECRET_FOR_UPLOADS)
  if (!payload) throw new Error("Upload token did not verify")
  await receiveLocalUpload(world.blobStore.dir, payload, body)
}

const uploadFile = async (
  world: World,
  options: { body?: Uint8Array; mimeType?: string; filename?: string } = {}
) => {
  const body = options.body ?? PNG_640x480
  const prepared = await world.caller.files.prepareUpload({
    workspace: world.workspace.slug,
    filename: options.filename ?? "photo.png",
    mimeType: options.mimeType ?? "image/png",
    sizeBytes: body.length,
  })
  await putUpload(world, prepared.uploadUrl, body)
  return prepared
}

describe("files upload flow", () => {
  it("prepares, uploads and finalizes, reading image dimensions from the header", async () => {
    const world = await setup("files-flow")

    const prepared = await world.caller.files.prepareUpload({
      workspace: world.workspace.slug,
      filename: "../holiday photo.png",
      mimeType: "image/png",
      sizeBytes: PNG_640x480.length,
    })
    expect(prepared).toMatchObject({
      storageKey: `ws-${world.workspace.id}/${prepared.fileId}`,
      method: "PUT",
      headers: { "content-type": "image/png" },
    })
    expect(prepared.uploadUrl).toMatch(/^http:\/\/uploads\.bios\.localhost:3001\/upload\//)
    const pending = await world.withRepos((repos) => repos.files.byId(prepared.fileId))
    expect(pending).toMatchObject({ status: "pending", filename: "holiday photo.png" })

    await putUpload(world, prepared.uploadUrl, PNG_640x480)
    expect(await world.blobStore.head(prepared.storageKey)).toMatchObject({ ready: false })
    const { file, attached } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
    })

    expect(attached).toBe(false)
    expect(file).toMatchObject({
      id: prepared.fileId,
      status: "ready",
      mimeType: "image/png",
      sizeBytes: PNG_640x480.length,
      width: 640,
      height: 480,
      thumbhash: null,
      uploadedByUserId: world.user.id,
    })
    const stream = await world.blobStore.getStream(prepared.storageKey)
    await stream?.body.cancel()
    expect(stream).toMatchObject({
      ready: true,
      contentType: "image/png",
      filename: "holiday photo.png",
      sizeBytes: PNG_640x480.length,
    })
  })

  it("keeps the header's dimensions over the client's and stores the thumbhash", async () => {
    const world = await setup("files-client-dims")
    const prepared = await uploadFile(world)

    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
      width: 1280,
      height: 960,
      thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI",
    })

    expect(file).toMatchObject({ width: 640, height: 480, thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI" })
  })

  it("stores a header past 65,535 px as declared, ignoring the client's spoofed size", async () => {
    const world = await setup("files-huge-dims")
    const png70000x2000 = PNG_640x480.slice()
    new DataView(png70000x2000.buffer).setUint32(16, 70_000)
    new DataView(png70000x2000.buffer).setUint32(20, 2_000)

    const bare = await uploadFile(world, { body: png70000x2000 })
    await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: bare.fileId,
    })
    const spoofed = await uploadFile(world, { body: png70000x2000 })
    await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: spoofed.fileId,
      width: 10,
      height: 10,
    })

    for (const fileId of [bare.fileId, spoofed.fileId]) {
      const row = await world.withRepos((repos) => repos.files.byId(fileId))
      expect(row).toMatchObject({ status: "ready", width: 70_000, height: 2_000 })
    }
  })

  it("falls back to the client's dimensions when the header can't be read", async () => {
    const world = await setup("files-client-fallback")
    const truncated = PNG_640x480.slice(0, 16)
    const prepared = await uploadFile(world, { body: truncated })

    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
      width: 1280,
      height: 960,
    })

    expect(file).toMatchObject({ mimeType: "image/png", width: 1280, height: 960 })
  })

  it("sniffs HTML disguised as a PNG and never stores a safe image type", async () => {
    const world = await setup("files-disguised")
    const prepared = await uploadFile(world, {
      body: new TextEncoder().encode("<html><script>alert(document.cookie)</script></html>"),
      mimeType: "image/png",
      filename: "cat.png",
    })

    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
      width: 100,
      height: 100,
    })

    expect(file).toMatchObject({ mimeType: "text/html", width: null, height: null })
    expect(await world.blobStore.head(prepared.storageKey)).toMatchObject({
      ready: true,
      contentType: "text/html",
      filename: "cat.png",
    })
  })

  it("keeps a declared script type on the row for display", async () => {
    const world = await setup("files-script")
    const prepared = await uploadFile(world, {
      body: new TextEncoder().encode("console.log('hi')\n"),
      mimeType: "text/javascript",
      filename: "app.js",
    })

    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
    })

    expect(file.mimeType).toBe("text/javascript")
    expect(
      await world.data.files.get({ workspace: world.workspace.slug, id: prepared.fileId })
    ).toMatchObject({ mimeType: "text/javascript" })
  })

  it("writes a Unicode filename onto the blob", async () => {
    const world = await setup("files-unicode-name")
    const prepared = await uploadFile(world, { filename: "Résumé été.png" })

    await world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: prepared.fileId })

    expect(await world.blobStore.head(prepared.storageKey)).toMatchObject({
      ready: true,
      filename: "Résumé été.png",
    })
  })

  it("leaves the row pending when the blob metadata cannot be committed", async () => {
    const world = await setup("files-finalize-fails")
    const prepared = await uploadFile(world)
    const finalize = vi
      .spyOn(world.blobStore, "finalize")
      .mockRejectedValueOnce(new Error("bucket unavailable"))

    await expect(
      world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: prepared.fileId })
    ).rejects.toThrow()
    expect(await world.withRepos((repos) => repos.files.byId(prepared.fileId))).toMatchObject({
      status: "pending",
    })
    expect(await world.blobStore.head(prepared.storageKey)).toMatchObject({ ready: false })

    finalize.mockRestore()
    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
    })
    expect(file.status).toBe("ready")
    expect(await world.blobStore.head(prepared.storageKey)).toMatchObject({ ready: true })
  })

  it("refuses to finalize before the bytes arrive", async () => {
    const world = await setup("files-early")
    const prepared = await world.caller.files.prepareUpload({
      workspace: world.workspace.slug,
      filename: "photo.png",
      mimeType: "image/png",
      sizeBytes: 10,
    })

    await expect(
      world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: prepared.fileId })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("rejects oversize and empty uploads", async () => {
    const world = await setup("files-size")

    await expect(
      world.caller.files.prepareUpload({
        workspace: world.workspace.slug,
        filename: "huge.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 50 * 1024 * 1024 + 1,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      world.caller.files.prepareUpload({
        workspace: world.workspace.slug,
        filename: "empty.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 0,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("accepts a client id once and rejects invalid or reused ids", async () => {
    const world = await setup("files-client-id")
    const id = uuidV7()
    const input = {
      workspace: world.workspace.slug,
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    }

    const prepared = await world.caller.files.prepareUpload({ ...input, id })
    expect(prepared.fileId).toBe(id)
    await expect(
      world.caller.files.prepareUpload({ ...input, id, sizeBytes: 6 })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(
      prepareUpload(
        { registry: world.registry, blobStore: world.blobStore },
        { ...input, workspaceId: world.workspace.id, userId: "someone-else", id }
      )
    ).rejects.toMatchObject({ httpStatus: 409 })
    await expect(
      world.caller.files.prepareUpload({ ...input, id: "not-a-uuid" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    await putUpload(world, prepared.uploadUrl, new TextEncoder().encode("hello"))
    await world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: id })
    await expect(world.caller.files.prepareUpload({ ...input, id })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it("hands a retry after a lost response a fresh URL for the same pending row", async () => {
    const world = await setup("files-prepare-retry")
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(parseUtc(now()))
    const id = uuidV7()
    const input = {
      workspace: world.workspace.slug,
      id,
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    }

    const first = await world.caller.files.prepareUpload(input)
    vi.setSystemTime(addSeconds(parseUtc(now()), 23 * 60 * 60))
    const retried = await world.caller.files.prepareUpload({ ...input, filename: "renamed.txt" })

    expect(retried.fileId).toBe(id)
    expect(retried.storageKey).toBe(first.storageKey)
    expect(retried.expiresAt > first.expiresAt).toBe(true)
    const row = await world.withRepos((repos) => repos.files.byId(id))
    expect(row).toMatchObject({ status: "pending", filename: "renamed.txt" })

    await putUpload(world, retried.uploadUrl, new TextEncoder().encode("hello"))
    vi.setSystemTime(addSeconds(parseUtc(now()), 2 * 60 * 60))
    expect(
      await runWorkspaceFileGc(
        { registry: world.registry, blobStore: world.blobStore },
        { workspaceId: world.workspace.id }
      )
    ).toMatchObject({ expiredPendingPurged: 0 })
    const { file } = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: id,
    })
    expect(file.status).toBe("ready")
  })

  it("finalizes without attaching when the owner is gone, keeping the file", async () => {
    const world = await setup("files-attach-gone")
    const slug = world.workspace.slug
    const document = await world.data.documents.create({ workspace: slug, title: "Plan" })
    await world.data.documents.delete({ workspace: slug, id: document.id })
    const prepared = await uploadFile(world)

    const result = await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId: prepared.fileId,
      attachToOwner: { kind: "document", id: document.id },
    })
    const missing = await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId: prepared.fileId,
      attachToOwner: { kind: "goal", id: "no-such-goal" },
    })

    expect(result).toMatchObject({ attached: false, file: { status: "ready" } })
    expect(missing.attached).toBe(false)
    expect(await world.withRepos((repos) => repos.fileLinks.forFile(prepared.fileId))).toEqual([])
  })

  it("attaches to the owner in the same finalize, idempotently on retry", async () => {
    const world = await setup("files-attach")
    const document = await world.data.documents.create({
      workspace: world.workspace.slug,
      title: "Fight plan",
    })
    const prepared = await uploadFile(world)
    const owner = { kind: "document" as const, id: document.id }

    const first = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
      attachToOwner: owner,
    })
    const retry = await world.caller.files.finalizeUpload({
      workspace: world.workspace.slug,
      fileId: prepared.fileId,
      attachToOwner: owner,
    })

    expect(first.attached).toBe(true)
    expect(retry).toMatchObject({ attached: true, file: { id: prepared.fileId, status: "ready" } })
    const tray = await world.data.files.forOwner({
      workspace: world.workspace.slug,
      ownerKey: `document:${document.id}`,
    })
    expect(tray.map(({ file }) => file.id)).toEqual([prepared.fileId])
  })

  it("hides another workspace's file from finalize", async () => {
    const world = await setup("files-own")
    const other = await setup("files-other")
    const prepared = await uploadFile(other)

    await expect(
      world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: prepared.fileId })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      world.caller.files.finalizeUpload({ workspace: other.workspace.slug, fileId: prepared.fileId })
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Workspace not found" })
  })
})

describe("files.mintMediaToken", () => {
  it("binds the default web token to its session instead of listing workspaces", async () => {
    const world = await setup("media-all")
    const second = await createWorkspaceForOwner({
      name: `Second ${unique()}`,
      slug: `media-second-${unique()}`,
      ownerId: world.user.id,
    })

    const minted = await world.caller.files.mintMediaToken()
    const payload = verifyMediaToken(minted.token)!

    expect(minted.filesBaseUrl).toBe("http://uploads.bios.localhost:3001")
    expect(payload).toMatchObject({ sub: world.user.id })
    expect([...payload!.ws].sort()).toEqual([world.workspace.id, second.id].sort())
  })

  it("scopes a token to one workspace or one file", async () => {
    const world = await setup("media-one")

    const workspaceToken = verifyMediaToken(
      (await world.caller.files.mintMediaToken({ workspace: world.workspace.slug })).token
    )!
    expect(workspaceToken.ws).toEqual([world.workspace.id])
    expect(canAccessFile(workspaceToken, world.workspace.id, "any-file")).toBe(true)

    const fileMinted = await world.caller.files.mintMediaToken({
      workspace: world.workspace.slug,
      fileId: "file-1",
    })
    const fileToken = verifyMediaToken(fileMinted.token)!
    expect(fileToken).toMatchObject({
      ws: [world.workspace.id],
      fileId: "file-1",
    })
    expect(fileToken.exp - fileToken.iat).toBeLessThanOrEqual(300)
    expect(canAccessFile(fileToken, world.workspace.id, "file-1")).toBe(true)
    expect(canAccessFile(fileToken, world.workspace.id, "file-2")).toBe(false)
  })

  it("rejects a workspace the caller is not a member of", async () => {
    const world = await setup("media-member")
    const other = await setup("media-outsider")

    await expect(
      world.caller.files.mintMediaToken({ workspace: other.workspace.slug })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("rejects a single-file token without a workspace", async () => {
    const world = await setup("media-no-ws")

    await expect(world.caller.files.mintMediaToken({ fileId: "file-1" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
  })

  it("rejects a signed-out caller", async () => {
    const caller = createCaller(
      createTRPCContext({ headers: new Headers(), session: null, user: null })
    )

    await expect(caller.files.mintMediaToken()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  })
})

describe("file garbage collection", () => {
  const gc = (world: World) =>
    runWorkspaceFileGc(
      { registry: world.registry, blobStore: world.blobStore },
      { workspaceId: world.workspace.id }
    )

  const freezeClock = () => {
    const current = parseUtc(now())
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(current)
  }

  const travel = (days: number) => {
    vi.setSystemTime(addSeconds(parseUtc(now()), days * DAY))
  }

  it("purges pending uploads older than 24 hours with their partial blob", async () => {
    const world = await setup("gc-pending")
    freezeClock()
    const abandoned = await uploadFile(world)
    const fresh = await world.caller.files.prepareUpload({
      workspace: world.workspace.slug,
      filename: "later.png",
      mimeType: "image/png",
      sizeBytes: 10,
    })

    expect(await gc(world)).toMatchObject({ expiredPendingPurged: 0 })
    travel(1.05)

    expect(await gc(world)).toMatchObject({ expiredPendingPurged: 2 })
    expect(await world.blobStore.head(abandoned.storageKey)).toBeNull()
    expect(
      await world.withRepos((repos) => repos.files.byIdIncludingDeleted(fresh.fileId))
    ).toBeNull()
  })

  it("marks orphans, clears them on Undo, and purges after the 30-day grace", async () => {
    const world = await setup("gc-orphans")
    freezeClock()
    const slug = world.workspace.slug
    const document = await world.data.documents.create({ workspace: slug, title: "Plan" })
    const kept = await uploadFile(world)
    const dropped = await uploadFile(world)
    await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId: kept.fileId,
      attachToOwner: { kind: "document", id: document.id },
    })
    await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId: dropped.fileId,
      attachToOwner: { kind: "document", id: document.id },
    })

    expect(await gc(world)).toEqual({
      workspaceId: world.workspace.id,
      expiredPendingPurged: 0,
      orphansMarked: 0,
      orphansCleared: 0,
      filesPurged: 0,
      purgeFailures: 0,
    })

    await world.data.documents.delete({ workspace: slug, id: document.id })
    expect(await gc(world)).toMatchObject({ orphansMarked: 2, orphansCleared: 0 })

    await world.data.documents.restore({ workspace: slug, id: document.id })
    expect(await gc(world)).toMatchObject({ orphansMarked: 0, orphansCleared: 2 })
    const restored = await world.withRepos((repos) => repos.files.byId(kept.fileId))
    expect(restored?.orphanedAt).toBeNull()

    await world.data.files.detach({
      workspace: slug,
      fileId: dropped.fileId,
      ownerKey: `document:${document.id}`,
    })
    expect(await gc(world)).toMatchObject({ orphansMarked: 1 })

    travel(29)
    expect(await gc(world)).toMatchObject({ filesPurged: 0 })
    expect(await world.blobStore.head(dropped.storageKey)).not.toBeNull()

    travel(2)
    expect(await gc(world)).toMatchObject({ filesPurged: 1 })
    expect(await world.blobStore.head(dropped.storageKey)).toBeNull()
    expect(
      await world.withRepos((repos) => repos.files.byIdIncludingDeleted(dropped.fileId))
    ).toBeNull()
    expect(await world.withRepos((repos) => repos.fileLinks.forFile(dropped.fileId))).toEqual([])
    expect(await world.blobStore.head(kept.storageKey)).not.toBeNull()
    expect(await world.withRepos((repos) => repos.files.byId(kept.fileId))).toMatchObject({
      status: "ready",
      orphanedAt: null,
    })
  })

  it("purges a soft-deleted file and its links after the grace window", async () => {
    const world = await setup("gc-deleted")
    freezeClock()
    const slug = world.workspace.slug
    const document = await world.data.documents.create({ workspace: slug, title: "Plan" })
    const prepared = await uploadFile(world)
    await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId: prepared.fileId,
      attachToOwner: { kind: "document", id: document.id },
    })
    await world.data.files.delete({ workspace: slug, id: prepared.fileId })

    travel(31)
    expect(await gc(world)).toMatchObject({ filesPurged: 1 })
    expect(await world.blobStore.head(prepared.storageKey)).toBeNull()
    expect(await world.withRepos((repos) => repos.fileLinks.forFile(prepared.fileId))).toEqual([])
    expect(
      await world.withRepos((repos) => repos.files.byIdIncludingDeleted(prepared.fileId))
    ).toBeNull()
  })

  it("runs through the admin router and refuses non-admins", async () => {
    const world = await setup("gc-router")
    const admin = await setup("gc-admin", "admin")

    await expect(world.caller.files.runGc({ workspace: world.workspace.slug })).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    expect(await admin.caller.files.runGc({ workspace: admin.workspace.slug })).toEqual([
      {
        workspaceId: admin.workspace.id,
        expiredPendingPurged: 0,
        orphansMarked: 0,
        orphansCleared: 0,
        filesPurged: 0,
        purgeFailures: 0,
      },
    ])
    await expect(admin.caller.files.runGc({ workspace: "no-such-workspace" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
  })

  // Holds GC inside its first blob delete until the test lets go, so other writes can race it.
  const pausedDeletes = (store: BlobStore) => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let paused = () => {}
    const reached = new Promise<void>((resolve) => {
      paused = resolve
    })
    const deleted: string[] = []
    const blobStore: BlobStore = {
      ...store,
      delete: async (key) => {
        paused()
        await gate
        deleted.push(key)
        await store.delete(key)
      },
    }
    return { blobStore, release, reached, deleted }
  }

  const insertRow = (world: World, row: Partial<FileRow> & Pick<FileRow, "storageKey">) =>
    world.withRepos((repos) => {
      const id = row.id ?? uuidV7()
      const at = row.createdAt ?? parseUtc(now())
      return repos.files.insert({
        id,
        filename: "forged.png",
        mimeType: "image/png",
        sizeBytes: PNG_640x480.length,
        status: "ready",
        uploadedByUserId: world.user.id,
        createdAt: at,
        updatedAt: at,
        ...row,
      })
    })

  it("never lets attach, restore or finalize revive a file GC has claimed", async () => {
    const world = await setup("gc-race")
    freezeClock()
    const slug = world.workspace.slug
    const area = await world.data.areas.create({
      workspace: slug,
      name: "Health",
      key: "HLT",
      color: "chart-2",
    })
    const orphan = await uploadFile(world)
    await world.caller.files.finalizeUpload({ workspace: slug, fileId: orphan.fileId })
    const deleted = await uploadFile(world)
    await world.caller.files.finalizeUpload({ workspace: slug, fileId: deleted.fileId })
    await world.data.files.delete({ workspace: slug, id: deleted.fileId })
    await gc(world)
    travel(31)
    const abandoned = await uploadFile(world)
    travel(2)

    const paused = pausedDeletes(world.blobStore)
    const running = runWorkspaceFileGc(
      { registry: world.registry, blobStore: paused.blobStore },
      { workspaceId: world.workspace.id }
    )
    await paused.reached

    const ownerKey = `area:${area.id}` as const
    expect(
      await world.data.files.attach({ workspace: slug, fileId: orphan.fileId, ownerKey })
    ).toBe(false)
    expect(await world.data.files.restore({ workspace: slug, id: deleted.fileId })).toBe(false)
    await expect(
      world.caller.files.finalizeUpload({ workspace: slug, fileId: abandoned.fileId })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    for (const fileId of [orphan.fileId, deleted.fileId, abandoned.fileId]) {
      expect(await world.data.files.get({ workspace: slug, id: fileId })).toBeNull()
    }

    paused.release()
    expect(await running).toMatchObject({ expiredPendingPurged: 1, filesPurged: 2 })
    for (const prepared of [orphan, deleted, abandoned]) {
      expect(await world.blobStore.head(prepared.storageKey)).toBeNull()
      expect(
        await world.withRepos((repos) => repos.files.existsIncludingDeleted(prepared.fileId))
      ).toBe(false)
    }
    expect(await world.data.files.forOwner({ workspace: slug, ownerKey })).toEqual([])
  })

  it("never lets a stale overlapping run purge a row recreated under the same id", async () => {
    const world = await setup("gc-overlap")
    freezeClock()
    const slug = world.workspace.slug
    const document = await world.data.documents.create({ workspace: slug, title: "Plan" })
    const fileId = uuidV7()
    const input = {
      workspace: slug,
      id: fileId,
      filename: "photo.png",
      mimeType: "image/png",
      sizeBytes: PNG_640x480.length,
    }
    const abandoned = await world.caller.files.prepareUpload(input)
    await putUpload(world, abandoned.uploadUrl, PNG_640x480)
    travel(2)

    // A registry of its own puts the stale run in another queue, as a second process would be.
    const paused = pausedDeletes(world.blobStore)
    const stale = runWorkspaceFileGc(
      { registry: { acquire: world.registry.acquire }, blobStore: paused.blobStore },
      { workspaceId: world.workspace.id }
    )
    await paused.reached

    expect(await gc(world)).toMatchObject({ filesPurged: 1 })
    expect(await world.blobStore.head(abandoned.storageKey)).toBeNull()

    const replacement = await world.caller.files.prepareUpload(input)
    expect(replacement.storageKey).toBe(abandoned.storageKey)
    await putUpload(world, replacement.uploadUrl, PNG_640x480)
    const finalized = await world.caller.files.finalizeUpload({
      workspace: slug,
      fileId,
      attachToOwner: { kind: "document", id: document.id },
    })
    expect(finalized.attached).toBe(true)
    await world.withRepos((repos) =>
      repos.fileRefs.replaceForSource(`document:${document.id}`, [{ fileId, blockId: null }])
    )

    paused.release()
    expect(await stale).toMatchObject({ expiredPendingPurged: 0, filesPurged: 0 })
    expect(paused.deleted).toEqual([abandoned.storageKey])
    expect(await world.data.files.get({ workspace: slug, id: fileId })).toMatchObject({
      status: "ready",
      storageKey: replacement.storageKey,
    })
    expect(
      (await world.withRepos((repos) => repos.fileLinks.forFile(fileId))).map(
        (link) => link.ownerKey
      )
    ).toEqual([`document:${document.id}`])
    expect(
      (await world.withRepos((repos) => repos.fileRefs.backlinksTo(fileId))).map(
        (ref) => ref.sourceKey
      )
    ).toEqual([`document:${document.id}`])
  })

  it("never lets a finalize paused across a purge mark the replacement row ready", async () => {
    const world = await setup("gc-finalize")
    freezeClock()
    const slug = world.workspace.slug
    const fileId = uuidV7()
    const input = {
      workspace: slug,
      id: fileId,
      filename: "photo.png",
      mimeType: "image/png",
      sizeBytes: PNG_640x480.length,
    }
    const abandoned = await world.caller.files.prepareUpload(input)
    await putUpload(world, abandoned.uploadUrl, PNG_640x480)
    travel(2)

    let resume = () => {}
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    let readOld = () => {}
    const reached = new Promise<void>((resolve) => {
      readOld = resolve
    })
    const pausedReads: BlobStore = {
      ...world.blobStore,
      readRange: async (key, start, end) => {
        const bytes = await world.blobStore.readRange(key, start, end)
        readOld()
        await gate
        return bytes
      },
    }
    const stale = finalizeUpload(
      { registry: world.registry, blobStore: pausedReads },
      { workspaceId: world.workspace.id, fileId }
    )
    await reached

    expect(await gc(world)).toMatchObject({ expiredPendingPurged: 1 })
    const replacement = await world.caller.files.prepareUpload(input)
    expect(replacement.storageKey).toBe(abandoned.storageKey)

    resume()
    await expect(stale).rejects.toBeInstanceOf(NotFoundError)
    expect(await world.data.files.get({ workspace: slug, id: fileId })).toMatchObject({
      status: "pending",
      storageKey: replacement.storageKey,
      width: null,
      height: null,
    })
  })

  it("runs overlapping sweeps of one workspace one after the other", async () => {
    const world = await setup("gc-queue")
    freezeClock()
    const abandoned = await uploadFile(world)
    travel(2)

    const paused = pausedDeletes(world.blobStore)
    const first = runWorkspaceFileGc(
      { registry: world.registry, blobStore: paused.blobStore },
      { workspaceId: world.workspace.id }
    )
    await paused.reached
    const second = runWorkspaceFileGc(
      { registry: world.registry, blobStore: paused.blobStore },
      { workspaceId: world.workspace.id }
    )

    paused.release()
    expect(await first).toMatchObject({ expiredPendingPurged: 1 })
    expect(await second).toMatchObject({ expiredPendingPurged: 0, filesPurged: 0 })
    expect(paused.deleted).toEqual([abandoned.storageKey])
  })

  it("keeps a row whose blob delete failed claimed and retries it on the next run", async () => {
    const world = await setup("gc-partial")
    freezeClock()
    const slug = world.workspace.slug
    const first = await uploadFile(world)
    const second = await uploadFile(world)
    for (const prepared of [first, second]) {
      await world.caller.files.finalizeUpload({ workspace: slug, fileId: prepared.fileId })
    }
    await gc(world)
    travel(31)

    const failing = new Set([first.storageKey])
    const flaky: BlobStore = {
      ...world.blobStore,
      delete: async (key) => {
        if (failing.has(key)) throw new Error("bucket unavailable")
        await world.blobStore.delete(key)
      },
    }
    const failed = await runWorkspaceFileGc(
      { registry: world.registry, blobStore: flaky },
      { workspaceId: world.workspace.id }
    )

    expect(failed).toMatchObject({ filesPurged: 1, purgeFailures: 1 })
    expect(await world.blobStore.head(second.storageKey)).toBeNull()
    expect(await world.blobStore.head(first.storageKey)).not.toBeNull()
    expect(await world.data.files.get({ workspace: slug, id: first.fileId })).toBeNull()
    expect(await world.data.files.restore({ workspace: slug, id: first.fileId })).toBe(false)
    expect(
      await world.withRepos((repos) => repos.files.existsIncludingDeleted(first.fileId))
    ).toBe(true)

    failing.clear()
    expect(
      await runWorkspaceFileGc(
        { registry: world.registry, blobStore: flaky },
        { workspaceId: world.workspace.id }
      )
    ).toMatchObject({ filesPurged: 1, purgeFailures: 0 })
    expect(await world.blobStore.head(first.storageKey)).toBeNull()
    expect(
      await world.withRepos((repos) => repos.files.existsIncludingDeleted(first.fileId))
    ).toBe(false)
  })

  it("drops a forged row pointing into another workspace without touching that blob", async () => {
    const world = await setup("gc-forged")
    freezeClock()
    // The victim's blob sits in the same store, as it would in a shared bucket.
    const target = { storageKey: fileStorageKey(uuidV7(), uuidV7()) }
    const put = await world.blobStore.preparePut({
      key: target.storageKey,
      contentType: "image/png",
      contentLength: PNG_640x480.length,
      expiresInSeconds: 60,
    })
    await putUpload(world, put.url, PNG_640x480)
    const forged = await insertRow(world, {
      storageKey: target.storageKey,
      orphanedAt: parseUtc(now()),
    })
    const forgedPending = await insertRow(world, {
      storageKey: target.storageKey,
      status: "pending",
    })
    travel(31)

    expect(await gc(world)).toMatchObject({ filesPurged: 1, expiredPendingPurged: 1 })
    expect(await world.blobStore.head(target.storageKey)).not.toBeNull()
    for (const row of [forged, forgedPending]) {
      expect(await world.withRepos((repos) => repos.files.existsIncludingDeleted(row.id))).toBe(
        false
      )
    }
  })

  it("refuses to finalize or re-prepare a forged row", async () => {
    const world = await setup("finalize-forged")
    const victim = await setup("finalize-victim")
    const target = await uploadFile(victim)
    const forged = await insertRow(world, {
      storageKey: target.storageKey,
      status: "pending",
    })

    await expect(
      world.caller.files.finalizeUpload({ workspace: world.workspace.slug, fileId: forged.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      world.caller.files.prepareUpload({
        workspace: world.workspace.slug,
        id: forged.id,
        filename: "forged.png",
        mimeType: "image/png",
        sizeBytes: PNG_640x480.length,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(forged.storageKey.startsWith(`ws-${world.workspace.id}/`)).toBe(false)
  })
})

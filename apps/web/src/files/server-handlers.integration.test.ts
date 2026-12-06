import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { createUseCaseContext, softDeleteFile, uuidV7 } from "@knight-os/data"
import { createWorkspaceRegistry } from "@knight-os/server/db/workspace-registry"
import {
  createLocalBlobStore,
  finalizeUpload,
  prepareUpload,
  receiveLocalUpload,
  verifyLocalUploadToken,
} from "@knight-os/server/services"
import { afterEach, describe, expect, it, vi } from "vitest"
import { handleFileGcPost, type FileGcDeps } from "./server-handlers"

const SECRET = "server-handlers-test-secret"

const PNG_640x480 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2,
  0x80, 0, 0, 1, 0xe0, 8, 6, 0, 0, 0, 0, 0, 0, 0,
])

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const setup = () => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  cleanups.push(() => registry.closeAll())
  const blobStore = createLocalBlobStore({
    dir: join(mkdtempSync(join(tmpdir(), "knight-os-blobs-")), "blobs"),
    secret: SECRET,
    uploadBaseUrl: "http://uploads.localhost:3001",
  })
  const workspaceA = uuidV7()
  const workspaceB = uuidV7()
  const serviceDeps = { registry, blobStore, maxFileSizeBytes: 1024 * 1024 }

  const upload = async (
    workspaceId: string,
    options: { filename?: string; finalize?: boolean } = {}
  ) => {
    const prepared = await prepareUpload(serviceDeps, {
      workspaceId,
      userId: "user-a",
      filename: options.filename ?? "photo.png",
      mimeType: "image/png",
      sizeBytes: PNG_640x480.length,
    })
    const payload = verifyLocalUploadToken(prepared.uploadUrl.split("/").at(-1)!, SECRET)
    await receiveLocalUpload(blobStore.dir, payload!, PNG_640x480)
    if (options.finalize !== false) {
      await finalizeUpload(serviceDeps, { workspaceId, fileId: prepared.fileId })
    }
    return prepared
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

  return { registry, blobStore, workspaceA, workspaceB, upload, bearer }
}

describe("file GC endpoint", () => {
  const GC_SECRET = "files-gc-test-secret"
  const DAY_SECONDS = 24 * 60 * 60

  const gc = (
    world: ReturnType<typeof setup>,
    options: { headers?: Record<string, string>; body?: unknown; deps?: Partial<FileGcDeps> } = {}
  ) =>
    handleFileGcPost(
      new Request("http://localhost/api/files/gc", {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      }),
      {
        registry: world.registry,
        blobStore: world.blobStore,
        gcSecret: GC_SECRET,
        listWorkspaceIds: () => Promise.resolve([world.workspaceA, world.workspaceB]),
        ...options.deps,
      }
    )

  it("runs the sweep for a caller holding the GC secret", async () => {
    const world = setup()
    const response = await gc(world, { headers: world.bearer(GC_SECRET) })

    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const { results } = (await response.json()) as { results: Array<{ workspaceId: string }> }
    expect(results.map((result) => result.workspaceId)).toEqual([
      world.workspaceA,
      world.workspaceB,
    ])
  })

  it("refuses a wrong secret", async () => {
    const world = setup()
    const response = await gc(world, { headers: world.bearer("not-the-secret") })

    expect(response.status).toBe(401)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("refuses a Bearer secret when none is configured", async () => {
    const world = setup()
    const response = await gc(world, {
      headers: world.bearer(GC_SECRET),
      deps: { gcSecret: null },
    })

    expect(response.status).toBe(401)
  })

  it("refuses a caller with neither a secret nor a session", async () => {
    const world = setup()
    const response = await gc(world)

    expect(response.status).toBe(401)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("lets an admin session run the sweep", async () => {
    const world = setup()
    const response = await gc(world, { deps: { sessionUserRole: "admin", gcSecret: null } })

    expect(response.status).toBe(200)
  })

  it("refuses a non-admin session", async () => {
    const world = setup()
    const response = await gc(world, { deps: { sessionUserRole: "user" } })

    expect(response.status).toBe(403)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("sweeps only the requested workspace", async () => {
    const world = setup()
    const response = await gc(world, {
      headers: world.bearer(GC_SECRET),
      body: { workspaceId: world.workspaceB },
    })

    const { results } = (await response.json()) as { results: Array<{ workspaceId: string }> }
    expect(results.map((result) => result.workspaceId)).toEqual([world.workspaceB])
  })

  it("keeps sweeping when one workspace fails", async () => {
    const world = setup()
    const response = await gc(world, {
      headers: world.bearer(GC_SECRET),
      deps: {
        listWorkspaceIds: () => Promise.resolve(["../escape", world.workspaceA]),
      },
    })

    expect(response.status).toBe(200)
    const { results } = (await response.json()) as {
      results: Array<{ workspaceId: string; error?: string }>
    }
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ workspaceId: "../escape", error: expect.any(String) })
    expect(results[1]).toMatchObject({ workspaceId: world.workspaceA })
    expect(results[1]?.error).toBeUndefined()
  })

  it("answers 404 for an unknown workspace without opening a database", async () => {
    const world = setup()
    const acquire = vi.fn(world.registry.acquire)
    const response = await gc(world, {
      headers: world.bearer(GC_SECRET),
      body: { workspaceId: "typo-workspace" },
      deps: { registry: { acquire } },
    })

    expect(response.status).toBe(404)
    expect(acquire).not.toHaveBeenCalled()
  })

  it("purges expired pending uploads and files past the Undo window", async () => {
    const world = setup()
    const pending = await world.upload(world.workspaceA, { finalize: false })
    const deleted = await world.upload(world.workspaceA)
    const kept = await world.upload(world.workspaceA, { filename: "kept.png" })
    const { database, release } = await world.registry.acquire(world.workspaceA)
    try {
      await softDeleteFile(
        createUseCaseContext({
          workspaceId: world.workspaceA,
          db: database.db,
          withTransaction: database.withTransaction,
        }),
        { id: deleted.fileId }
      )
    } finally {
      release()
    }

    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(addSeconds(parseUtc(now()), 31 * DAY_SECONDS))
    const response = await gc(world, {
      headers: world.bearer(GC_SECRET),
      body: { workspaceId: world.workspaceA },
    })

    expect(response.status).toBe(200)
    const { results } = (await response.json()) as {
      results: Array<{ expiredPendingPurged: number; filesPurged: number; orphansMarked: number }>
    }
    expect(results[0]).toMatchObject({ expiredPendingPurged: 1, filesPurged: 1, orphansMarked: 1 })
    expect(await world.blobStore.head(`ws-${world.workspaceA}/${pending.fileId}`)).toBeNull()
    expect(await world.blobStore.head(`ws-${world.workspaceA}/${deleted.fileId}`)).toBeNull()
    expect(await world.blobStore.head(`ws-${world.workspaceA}/${kept.fileId}`)).not.toBeNull()
  })
})

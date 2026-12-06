import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { createUseCaseContext, softDeleteFile, uuidV7 } from "@knight-os/data"
import { createWorkspaceRegistry } from "@knight-os/server/db/workspace-registry"
import {
  createLocalBlobStore,
  finalizeUpload,
  prepareUpload,
  signMediaToken,
  UPLOAD_URL_TTL_SECONDS,
} from "@knight-os/server/services"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createFilesFetchHandler,
  MAX_COOKIE_BODY_BYTES,
  MEDIA_COOKIE_NAME,
  parseFileSplat,
  parseRangeHeader,
  resolveAppOrigin,
  type FilesHandlerDeps,
} from "./handler"
import { createNodeFilesServer } from "./server"

const SECRET = "files-handler-test-secret"
const APP_ORIGIN = "https://app.bios.test"
const FILES_ORIGIN = "https://uploads.bios.test"
const SANDBOX_CSP = "default-src 'none'; sandbox"
const PDF_CSP = "default-src 'none'; object-src 'self'"

const PNG_640x480 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2,
  0x80, 0, 0, 1, 0xe0, 8, 6, 0, 0, 0, 0, 0, 0, 0,
])
const PDF = new TextEncoder().encode("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n")
const HTML = new TextEncoder().encode("<html><script>alert(document.cookie)</script></html>")

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type RequestOptions = {
  method?: string
  headers?: Record<string, string>
  body?: RequestInit["body"]
}

const setup = (overrides: Partial<FilesHandlerDeps> = {}) => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  cleanups.push(() => registry.closeAll())
  const blobStore = createLocalBlobStore({
    dir: join(mkdtempSync(join(tmpdir(), "knight-os-blobs-")), "blobs"),
    secret: SECRET,
    uploadBaseUrl: FILES_ORIGIN,
  })
  const deps: FilesHandlerDeps = {
    blobStore,
    secret: SECRET,
    appOrigin: APP_ORIGIN,
    localBlobsDir: blobStore.dir,
    ...overrides,
  }
  const handle = createFilesFetchHandler(deps)
  const workspaceA = uuidV7()
  const workspaceB = uuidV7()
  const userA = "user-a"
  const userB = "user-b"
  const serviceDeps = { registry, blobStore, maxFileSizeBytes: 1024 * 1024 }

  const request = (path: string, options: RequestOptions = {}) =>
    handle(
      new Request(new URL(path, FILES_ORIGIN), {
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        ...(options.body !== undefined && { body: options.body }),
      })
    )

  const prepare = (
    workspaceId: string,
    options: { sizeBytes: number; mimeType?: string; filename?: string }
  ) =>
    prepareUpload(serviceDeps, {
      workspaceId,
      userId: userA,
      filename: options.filename ?? "photo.png",
      mimeType: options.mimeType ?? "image/png",
      sizeBytes: options.sizeBytes,
    })

  const upload = async (
    workspaceId: string,
    options: {
      body?: Uint8Array<ArrayBuffer>
      mimeType?: string
      filename?: string
      finalize?: boolean
    } = {}
  ) => {
    const body = options.body ?? PNG_640x480
    const prepared = await prepare(workspaceId, { ...options, sizeBytes: body.length })
    const put = await request(prepared.uploadUrl, { method: "PUT", body })
    expect(put.status).toBe(204)
    if (options.finalize !== false) {
      await finalizeUpload(serviceDeps, { workspaceId, fileId: prepared.fileId })
    }
    return prepared
  }

  const serve = (path: string, headers: Record<string, string> = {}) =>
    request(`/f/${path}`, { headers })

  const fileRow = async (workspaceId: string, fileId: string) => {
    const { database, release } = await registry.acquire(workspaceId)
    try {
      return await createUseCaseContext({
        workspaceId,
        db: database.db,
        withTransaction: database.withTransaction,
      }).repos.files.byIdIncludingDeleted(fileId)
    } finally {
      release()
    }
  }

  return {
    deps,
    handle,
    registry,
    blobStore,
    serviceDeps,
    workspaceA,
    workspaceB,
    userA,
    userB,
    request,
    prepare,
    upload,
    serve,
    fileRow,
  }
}

type World = ReturnType<typeof setup>

const workspaceToken = (sub: string, ws: string[]) => signMediaToken({ sub, ws }, SECRET).token

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

const exchangeCookie = (world: World, token: string, origin: string | null = APP_ORIGIN) =>
  world.request("/auth/cookie", {
    method: "POST",
    headers: {
      ...(origin !== null && { origin }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ token }),
  })

const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

const tokenOf = (uploadUrl: string) => uploadUrl.split("/").at(-1)!

describe("resolveAppOrigin", () => {
  it("prefers APP_ORIGIN, then BETTER_AUTH_URL, then the dev app", () => {
    expect(
      resolveAppOrigin({ APP_ORIGIN: "https://app.bios.test/", BETTER_AUTH_URL: "https://x.test" })
    ).toBe("https://app.bios.test")
    expect(resolveAppOrigin({ BETTER_AUTH_URL: "http://localhost:3100/api" })).toBe(
      "http://localhost:3100"
    )
    expect(resolveAppOrigin({})).toBe("http://app.bios.localhost:3000")
  })
})

describe("parseFileSplat", () => {
  it("accepts a workspace, a file and an optional filename", () => {
    expect(parseFileSplat("ws-1/file-1")).toEqual({
      workspaceId: "ws-1",
      fileId: "file-1",
      filename: undefined,
    })
    expect(parseFileSplat("ws-1/file-1/R%C3%A9sum%C3%A9.pdf")?.filename).toBe("Résumé.pdf")
  })

  it.each([
    "ws-1",
    "ws-1/a/b/c",
    "ws-1//name.png",
    "ws-1/file-1/",
    "ws-1/file-1/.",
    "ws-1/file-1/..",
    "ws-1/file-1/%2e%2e",
    "ws-1/file-1/%2F%2Fevil.test",
    "ws-1/file-1/%E0%A4%A",
    "..%2F..%2Fevil/file-1",
    "ws.1/file-1",
  ])("rejects %s", (splat) => {
    expect(parseFileSplat(splat)).toBeNull()
  })
})

describe("routes", () => {
  it("answers the health check", async () => {
    const world = setup()
    const response = await world.request("/health")

    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ status: "ok" })
  })

  it.each([
    "/",
    "/sign-in",
    "/api/trpc",
    "/api/trpc/files.mintMediaToken",
    "/api/auth/get-session",
    "/api/files/ws-1/file-1",
    "/api/files/upload/abc",
    "/api/files/auth/cookie",
    "/api/files/gc",
    "/api/health",
    "/f",
    "/upload/",
  ])("has no %s route", async (path) => {
    const world = setup()
    for (const method of ["GET", "POST"]) {
      const response = await world.request(path, { method })
      expect(response.status).toBe(404)
      expect(response.headers.get("cache-control")).toBe("no-store")
    }
  })

  it("refuses other methods on its own routes", async () => {
    const world = setup()
    const cases: Array<[string, string, string]> = [
      ["/health", "POST", "GET"],
      ["/f/ws-1/file-1", "POST", "GET, HEAD"],
      ["/f/ws-1/file-1", "PUT", "GET, HEAD"],
      ["/f/ws-1/file-1", "DELETE", "GET, HEAD"],
      ["/auth/cookie", "GET", "POST, DELETE, OPTIONS"],
      ["/auth/cookie", "PUT", "POST, DELETE, OPTIONS"],
      ["/upload/abc.def", "GET", "PUT, OPTIONS"],
      ["/upload/abc.def", "POST", "PUT, OPTIONS"],
    ]
    for (const [path, method, allow] of cases) {
      const response = await world.request(path, { method })
      expect(response.status).toBe(405)
      expect(response.headers.get("allow")).toBe(allow)
      expect(response.headers.get("cache-control")).toBe("no-store")
    }
  })
})

describe("file serving", () => {
  it("serves an uploaded file with a Bearer token", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(
      `${world.workspaceA}/${fileId}/photo.png`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("content-length")).toBe(String(PNG_640x480.length))
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("serves through the bios_media cookie set by the exchange", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const exchange = await exchangeCookie(world, workspaceToken(world.userA, [world.workspaceA]))
    expect(exchange.status).toBe(204)
    const cookie = exchange.headers.get("set-cookie")!.split(";")[0]

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      cookie: `other=1; ${cookie}`,
    })
    expect(response.status).toBe(200)
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("ignores app session cookies entirely", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const path = `${world.workspaceA}/${fileId}`
    const sessionCookies =
      "better-auth.session_token=signed.session; __Secure-better-auth.session_token=signed.session"

    const sessionOnly = await world.serve(path, { cookie: sessionCookies })
    expect(sessionOnly.status).toBe(401)
    expect(sessionOnly.headers.get("cache-control")).toBe("no-store")

    const staleMedia = await world.serve(path, {
      cookie: `${sessionCookies}; ${MEDIA_COOKIE_NAME}=${workspaceToken(world.userB, [world.workspaceB])}`,
    })
    expect(staleMedia.status).toBe(404)
  })

  it("rejects anonymous requests with 401 and no-store", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(`${world.workspaceA}/${fileId}`)
    expect(response.status).toBe(401)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("rejects a tampered Bearer token even beside a valid cookie", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const token = workspaceToken(world.userA, [world.workspaceA])

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      ...bearer(`${token}x`),
      cookie: `${MEDIA_COOKIE_NAME}=${token}`,
    })
    expect(response.status).toBe(401)
  })

  it("keeps workspaces apart for tokens and cookies", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceB)
    const path = `${world.workspaceB}/${fileId}`
    const tokenForA = workspaceToken(world.userA, [world.workspaceA])

    const viaBearer = await world.serve(path, bearer(tokenForA))
    expect(viaBearer.status).toBe(404)
    expect(viaBearer.headers.get("cache-control")).toBe("no-store")

    const viaCookie = await world.serve(path, { cookie: `${MEDIA_COOKIE_NAME}=${tokenForA}` })
    expect(viaCookie.status).toBe(404)
  })

  it("limits a single-file token to its own file", async () => {
    const world = setup()
    const first = await world.upload(world.workspaceA)
    const second = await world.upload(world.workspaceA)
    const { token } = signMediaToken(
      { sub: world.userA, ws: [world.workspaceA], fileId: first.fileId, ttlSeconds: 60 },
      SECRET
    )

    expect((await world.serve(`${world.workspaceA}/${first.fileId}`, bearer(token))).status).toBe(
      200
    )
    expect((await world.serve(`${world.workspaceA}/${second.fileId}`, bearer(token))).status).toBe(
      404
    )
  })

  it("hides pending uploads and releases the unread blob stream", async () => {
    const world = setup()
    const { fileId, storageKey } = await world.upload(world.workspaceA, { finalize: false })
    const cancelled = vi.fn()
    const getStream = world.blobStore.getStream
    const handle = createFilesFetchHandler({
      ...world.deps,
      blobStore: {
        ...world.blobStore,
        getStream: async (key) => {
          const stream = await getStream(key)
          if (!stream) return null
          const reader = stream.body.getReader()
          return {
            ...stream,
            body: new ReadableStream<Uint8Array>({
              pull: async (controller) => {
                const { done, value } = await reader.read()
                if (done) controller.close()
                else controller.enqueue(value)
              },
              cancel: async (reason) => {
                cancelled()
                await reader.cancel(reason)
              },
            }),
          }
        },
      },
    })

    expect(await world.blobStore.head(storageKey)).toMatchObject({ ready: false })
    const response = await handle(
      new Request(new URL(`/f/${world.workspaceA}/${fileId}`, FILES_ORIGIN), {
        headers: bearer(workspaceToken(world.userA, [world.workspaceA])),
      })
    )
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it("serves from blob metadata alone, without any workspace database", async () => {
    const world = setup()
    const workspaceId = uuidV7()
    const fileId = uuidV7()
    const storageKey = `ws-${workspaceId}/${fileId}`
    const prepared = await world.blobStore.preparePut({
      key: storageKey,
      contentType: "application/pdf",
      contentLength: PDF.length,
      expiresInSeconds: 60,
    })
    expect((await world.request(prepared.url, { method: "PUT", body: PDF })).status).toBe(204)
    const path = `${workspaceId}/${fileId}`
    const headers = bearer(workspaceToken(world.userA, [workspaceId]))

    expect((await world.serve(path, headers)).status).toBe(404)

    await world.blobStore.finalize(storageKey, {
      contentType: "application/pdf",
      filename: "Résumé.pdf",
    })
    const response = await world.serve(path, headers)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/pdf")
    expect(response.headers.get("content-disposition")).toBe(
      `inline; filename="Resume.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9.pdf`
    )
    expect(response.headers.get("content-security-policy")).toBe(PDF_CSP)
    expect(await bytesOf(response)).toEqual(PDF)
  })

  it("serves the verified type and stored filename, not the URL's filename", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA, { filename: "holiday.png" })

    const response = await world.serve(
      `${world.workspaceA}/${fileId}/evil.html?download=1`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="holiday.png"/
    )
  })

  it("returns 404 once the blob is deleted", async () => {
    const world = setup()
    const { fileId, storageKey } = await world.upload(world.workspaceA)
    const path = `${world.workspaceA}/${fileId}`
    const headers = bearer(workspaceToken(world.userA, [world.workspaceA]))
    expect((await world.serve(path, headers)).status).toBe(200)

    await world.blobStore.delete(storageKey)

    const response = await world.serve(path, headers)
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("keeps soft-deleted files readable during the Undo window", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const { database, release } = await world.registry.acquire(world.workspaceA)
    try {
      await softDeleteFile(
        createUseCaseContext({
          workspaceId: world.workspaceA,
          db: database.db,
          withTransaction: database.withTransaction,
        }),
        { id: fileId }
      )
    } finally {
      release()
    }

    const response = await world.serve(
      `${world.workspaceA}/${fileId}`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )
    expect(response.status).toBe(200)
  })

  it("returns 404 for unknown files and malformed paths", async () => {
    const world = setup()
    const headers = bearer(workspaceToken(world.userA, [world.workspaceA]))

    for (const path of [
      `${world.workspaceA}/${uuidV7()}`,
      `${world.workspaceA}`,
      `${world.workspaceA}/a/b/c`,
      `${world.workspaceA}//name.png`,
      `${world.workspaceA}/file-1/%2e%2e`,
    ]) {
      const response = await world.serve(path, headers)
      expect(response.status).toBe(404)
      expect(response.headers.get("cache-control")).toBe("no-store")
    }
  })
})

describe("file serving headers", () => {
  const fetchAs = async (
    world: World,
    options: { body: Uint8Array<ArrayBuffer>; mimeType: string; filename: string },
    query = ""
  ) => {
    const { fileId } = await world.upload(world.workspaceA, options)
    return world.serve(
      `${world.workspaceA}/${fileId}/${options.filename}${query}`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )
  }

  const png = { body: PNG_640x480, mimeType: "image/png", filename: "photo.png" }
  const pdf = { body: PDF, mimeType: "application/pdf", filename: "plan.pdf" }

  it("shows raster images inline in a sandbox", async () => {
    const response = await fetchAs(setup(), png)
    expect(response.headers.get("content-disposition")).toMatch(/^inline/)
    expect(response.headers.get("content-security-policy")).toBe(SANDBOX_CSP)
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })

  it("shows PDFs inline without a sandbox because this origin is isolated", async () => {
    const response = await fetchAs(setup(), pdf)
    expect(response.headers.get("content-type")).toBe("application/pdf")
    expect(response.headers.get("content-disposition")).toMatch(/^inline/)
    expect(response.headers.get("content-security-policy")).toBe(PDF_CSP)
  })

  it("downloads images and PDFs with ?download=1", async () => {
    const world = setup()
    const image = await fetchAs(world, png, "?download=1")
    expect(image.headers.get("content-disposition")).toMatch(/^attachment; filename="photo.png"/)
    const document = await fetchAs(world, pdf, "?download=1")
    expect(document.headers.get("content-type")).toBe("application/pdf")
    expect(document.headers.get("content-disposition")).toMatch(/^attachment; filename="plan.pdf"/)
    expect(document.headers.get("content-security-policy")).toBe(SANDBOX_CSP)
  })

  it("downloads HTML disguised as a PNG as an opaque stream in a sandbox", async () => {
    const response = await fetchAs(setup(), {
      body: HTML,
      mimeType: "image/png",
      filename: "cat.png",
    })
    expect(response.headers.get("content-type")).toBe("application/octet-stream")
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/)
    expect(response.headers.get("content-security-policy")).toBe(SANDBOX_CSP)
  })

  it("serves a declared script as an opaque download while the row keeps its type", async () => {
    const world = setup()
    const script = new TextEncoder().encode("document.title = 'pwned'\n")
    const { fileId } = await world.upload(world.workspaceA, {
      body: script,
      mimeType: "text/javascript",
      filename: "app.js",
    })

    const response = await world.serve(
      `${world.workspaceA}/${fileId}/app.js`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/octet-stream")
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="app.js"/)
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toBe(SANDBOX_CSP)
    expect(await bytesOf(response)).toEqual(script)
    expect((await world.fileRow(world.workspaceA, fileId))?.mimeType).toBe("text/javascript")
  })
})

describe("byte ranges", () => {
  const ranged = async (range: string | null, method = "GET") => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    return world.request(`/f/${world.workspaceA}/${fileId}`, {
      method,
      headers: {
        ...bearer(workspaceToken(world.userA, [world.workspaceA])),
        ...(range === null ? {} : { range }),
      },
    })
  }
  const total = PNG_640x480.length

  it("parses one range in each form and ignores the rest", () => {
    expect(parseRangeHeader(null, 10)).toEqual({ kind: "whole" })
    expect(parseRangeHeader("bytes=2-5", 10)).toEqual({ kind: "part", range: { start: 2, end: 5 } })
    expect(parseRangeHeader("bytes=7-", 10)).toEqual({ kind: "part", range: { start: 7, end: 9 } })
    expect(parseRangeHeader("bytes=-3", 10)).toEqual({ kind: "part", range: { start: 7, end: 9 } })
    expect(parseRangeHeader("bytes=-30", 10)).toEqual({ kind: "part", range: { start: 0, end: 9 } })
    expect(parseRangeHeader("bytes=5-50", 10)).toEqual({ kind: "part", range: { start: 5, end: 9 } })
    expect(parseRangeHeader("bytes=10-", 10)).toEqual({ kind: "unsatisfiable" })
    expect(parseRangeHeader("bytes=-0", 10)).toEqual({ kind: "unsatisfiable" })
    expect(parseRangeHeader("bytes=0-1,4-5", 10)).toEqual({ kind: "whole" })
    expect(parseRangeHeader("bytes=5-2", 10)).toEqual({ kind: "whole" })
    expect(parseRangeHeader("items=0-1", 10)).toEqual({ kind: "whole" })
  })

  it("answers one range with 206 and its slice", async () => {
    const response = await ranged("bytes=2-9")

    expect(response.status).toBe(206)
    expect(response.headers.get("content-range")).toBe(`bytes 2-9/${total}`)
    expect(response.headers.get("content-length")).toBe("8")
    expect(response.headers.get("accept-ranges")).toBe("bytes")
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(await bytesOf(response)).toEqual(PNG_640x480.subarray(2, 10))
  })

  it("answers a suffix range with the last bytes", async () => {
    const response = await ranged("bytes=-4")

    expect(response.status).toBe(206)
    expect(response.headers.get("content-range")).toBe(`bytes ${total - 4}-${total - 1}/${total}`)
    expect(await bytesOf(response)).toEqual(PNG_640x480.subarray(total - 4))
  })

  it("answers 416 for a range past the end", async () => {
    const response = await ranged(`bytes=${total}-`)

    expect(response.status).toBe(416)
    expect(response.headers.get("content-range")).toBe(`bytes */${total}`)
    expect(response.headers.get("accept-ranges")).toBe("bytes")
  })

  it("sends the whole file for a multi-range request", async () => {
    const response = await ranged("bytes=0-1,4-5")

    expect(response.status).toBe(200)
    expect(response.headers.get("accept-ranges")).toBe("bytes")
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("answers HEAD with headers and no body", async () => {
    const response = await ranged(null, "HEAD")

    expect(response.status).toBe(200)
    expect(response.headers.get("content-length")).toBe(String(total))
    expect(response.headers.get("accept-ranges")).toBe("bytes")
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(await response.text()).toBe("")
  })

  it("hides pending uploads from HEAD and ranged reads", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA, { finalize: false })
    const headers = bearer(workspaceToken(world.userA, [world.workspaceA]))
    const path = `/f/${world.workspaceA}/${fileId}`

    expect((await world.request(path, { method: "HEAD", headers })).status).toBe(404)
    expect(
      (await world.request(path, { headers: { ...headers, range: "bytes=0-3" } })).status
    ).toBe(404)
  })

  it("refuses HEAD and ranged reads without a token", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const path = `/f/${world.workspaceA}/${fileId}`

    expect((await world.request(path, { method: "HEAD" })).status).toBe(401)
    expect((await world.request(path, { headers: { range: "bytes=0-3" } })).status).toBe(401)
  })
})

describe("media cookie exchange", () => {
  it("answers the preflight for the app origin only", async () => {
    const world = setup()
    const preflight = (origin: string | null) =>
      world.request("/auth/cookie", {
        method: "OPTIONS",
        headers: origin === null ? {} : { origin },
      })

    const allowed = await preflight(APP_ORIGIN)
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true")
    expect(allowed.headers.get("access-control-allow-methods")).toBe("POST, DELETE, OPTIONS")
    expect(allowed.headers.get("vary")).toBe("Origin")

    expect((await preflight("https://evil.test")).status).toBe(403)
    expect((await preflight(null)).status).toBe(403)
  })

  it("sets a host-only HttpOnly cookie for the app origin", async () => {
    const world = setup()
    const response = await exchangeCookie(world, workspaceToken("user-a", ["ws-a"]))

    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(response.headers.get("access-control-allow-credentials")).toBe("true")
    expect(response.headers.get("cache-control")).toBe("no-store")
    const cookie = response.headers.get("set-cookie")!
    expect(cookie).toMatch(new RegExp(`^${MEDIA_COOKIE_NAME}=`))
    expect(cookie).toContain("Path=/")
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("SameSite=Lax")
    expect(cookie).toContain("Secure")
    expect(cookie).not.toMatch(/domain=/i)
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1])
    expect(maxAge).toBeGreaterThan(29 * 60)
    expect(maxAge).toBeLessThanOrEqual(30 * 60)
  })

  it("marks the cookie Secure behind an https proxy and not on plain http", async () => {
    const world = setup({ appOrigin: "http://localhost:3000" })
    const send = (headers: Record<string, string>) =>
      world.handle(
        new Request("http://uploads.localhost:3001/auth/cookie", {
          method: "POST",
          headers: { origin: "http://localhost:3000", "content-type": "application/json", ...headers },
          body: JSON.stringify({ token: workspaceToken("user-a", ["ws-a"]) }),
        })
      )

    expect((await send({})).headers.get("set-cookie")).not.toContain("Secure")
    expect((await send({ "x-forwarded-proto": "https" })).headers.get("set-cookie")).toContain(
      "Secure"
    )
  })

  it("refuses other origins, bad bodies, bad tokens and single-file tokens", async () => {
    const world = setup()
    const token = workspaceToken("user-a", ["ws-a"])
    expect((await exchangeCookie(world, token, "https://evil.test")).status).toBe(403)
    expect((await exchangeCookie(world, token, null)).status).toBe(403)
    expect((await exchangeCookie(world, `${token}x`)).status).toBe(401)

    const badBody = await world.request("/auth/cookie", {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": "application/json" },
      body: "not json",
    })
    expect(badBody.status).toBe(400)

    const singleFile = signMediaToken(
      { sub: "user-a", ws: ["ws-a"], fileId: "file-1", ttlSeconds: 60 },
      SECRET
    ).token
    const refused = await exchangeCookie(world, singleFile)
    expect(refused.status).toBe(400)
    expect(refused.headers.get("set-cookie")).toBeNull()
  })

  it("refuses an expired token", async () => {
    const world = setup()
    const token = workspaceToken("user-a", ["ws-a"])
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(addSeconds(parseUtc(now()), 31 * 60))

    expect((await exchangeCookie(world, token)).status).toBe(401)
  })

  it("refuses a token carrying cookie attributes after its signature", async () => {
    const world = setup()
    const token = workspaceToken("user-a", ["ws-a"])
    const response = await exchangeCookie(
      world,
      `${token}=; Max-Age=99999999; SameSite=None; Path=/f`
    )

    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("never puts a non-canonical token spelling into the cookie", async () => {
    const world = setup()
    const token = workspaceToken("user-a", ["ws-a"])
    const [payload, signature] = token.split(".") as [string, string]
    for (const forged of [
      `${token}; Domain=.bios.test`,
      `${token}=`,
      `${token}\r\nX: 1`,
      `${payload}.${signature}==`,
      `${token}.extra`,
      "a".repeat(4097),
    ]) {
      const response = await exchangeCookie(world, forged)
      expect(response.status).toBe(401)
      expect(response.headers.get("set-cookie")).toBeNull()
    }
  })

  it("refuses a body larger than a token before parsing it", async () => {
    const world = setup()
    const huge = JSON.stringify({ token: "a".repeat(MAX_COOKIE_BODY_BYTES) })

    const declared = await world.request("/auth/cookie", {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": "application/json" },
      body: huge,
    })
    expect(declared.status).toBe(413)
    expect(declared.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)

    // Node needs `duplex` for a streamed body; the DOM RequestInit type doesn't list it.
    const streamedInit: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { origin: APP_ORIGIN },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(huge))
          controller.close()
        },
      }),
      duplex: "half",
    }
    const streamed = await world.handle(new Request(`${FILES_ORIGIN}/auth/cookie`, streamedInit))
    expect(streamed.status).toBe(413)
    expect(streamed.headers.get("set-cookie")).toBeNull()
  })

  it("clears the cookie on sign-out for the app origin only", async () => {
    const world = setup()
    const remove = (origin: string | null) =>
      world.request("/auth/cookie", {
        method: "DELETE",
        headers: origin === null ? {} : { origin },
      })

    const cleared = await remove(APP_ORIGIN)
    expect(cleared.status).toBe(204)
    expect(cleared.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(cleared.headers.get("access-control-allow-credentials")).toBe("true")
    expect(cleared.headers.get("cache-control")).toBe("no-store")
    const cookie = cleared.headers.get("set-cookie")!
    expect(cookie).toMatch(new RegExp(`^${MEDIA_COOKIE_NAME}=;`))
    expect(cookie).toContain("Max-Age=0")
    expect(cookie).toContain("Path=/")
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("Secure")
    expect(cookie).not.toMatch(/domain=/i)

    for (const origin of ["https://evil.test", null]) {
      const refused = await remove(origin)
      expect(refused.status).toBe(403)
      expect(refused.headers.get("set-cookie")).toBeNull()
    }
  })
})

describe("local upload receiver", () => {
  const put = (
    world: World,
    token: string,
    body: Uint8Array<ArrayBuffer>,
    headers: Record<string, string> = {}
  ) => world.request(`/upload/${token}`, { method: "PUT", body, headers })

  it("prepares upload URLs on the files origin", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    expect(prepared.uploadUrl.startsWith(`${FILES_ORIGIN}/upload/`)).toBe(true)
  })

  it("answers the upload preflight for the app origin only", async () => {
    const world = setup()
    const preflight = (origin: string | null) =>
      world.request("/upload/abc.def", {
        method: "OPTIONS",
        headers: {
          ...(origin !== null && { origin }),
          "access-control-request-method": "PUT",
          "access-control-request-headers": "content-type",
        },
      })

    const allowed = await preflight(APP_ORIGIN)
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(allowed.headers.get("access-control-allow-methods")).toBe("PUT, OPTIONS")
    expect(allowed.headers.get("access-control-allow-headers")).toBe(
      "Content-Type, Content-Length, If-None-Match"
    )
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull()
    expect(allowed.headers.get("vary")).toBe("Origin")
    expect(allowed.headers.get("cache-control")).toBe("no-store")

    expect((await preflight("https://evil.test")).status).toBe(403)
    expect((await preflight(null)).status).toBe(403)
  })

  it("accepts a PUT from the app origin with CORS headers and from callers without an Origin", async () => {
    const world = setup()
    const fromApp = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const browser = await put(world, tokenOf(fromApp.uploadUrl), PNG_640x480, {
      origin: APP_ORIGIN,
      "content-type": "image/png",
    })
    expect(browser.status).toBe(204)
    expect(browser.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(browser.headers.get("vary")).toBe("Origin")

    const fromCli = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const cli = await put(world, tokenOf(fromCli.uploadUrl), PNG_640x480)
    expect(cli.status).toBe(204)
    expect(cli.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("refuses a PUT from another origin before touching storage", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })

    const response = await put(world, tokenOf(prepared.uploadUrl), PNG_640x480, {
      origin: "https://evil.test",
    })
    expect(response.status).toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    expect(await world.blobStore.head(prepared.storageKey)).toBeNull()
  })

  it("rejects a body that does not match the prepared size", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })

    const response = await put(world, tokenOf(prepared.uploadUrl), PNG_640x480.subarray(0, 10), {
      origin: APP_ORIGIN,
    })
    expect(response.status).toBe(400)
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(await world.blobStore.head(prepared.storageKey)).toBeNull()
  })

  it("rejects tampered, foreign and expired tokens", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const token = tokenOf(prepared.uploadUrl)

    expect((await put(world, `${token}x`, PNG_640x480)).status).toBe(401)
    const foreign = setup({ secret: "other" })
    expect((await put(foreign, token, PNG_640x480)).status).toBe(401)

    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(addSeconds(parseUtc(now()), UPLOAD_URL_TTL_SECONDS + 1))
    expect((await put(world, token, PNG_640x480)).status).toBe(401)
  })

  it("refuses to replace a finalized upload through its still-valid URL", async () => {
    const world = setup()
    const { fileId, uploadUrl } = await world.upload(world.workspaceA)
    const sameLengthHtml = new Uint8Array(PNG_640x480.length).fill(0x20)
    sameLengthHtml.set(HTML.subarray(0, PNG_640x480.length))

    const replay = await put(world, tokenOf(uploadUrl), sameLengthHtml, { origin: APP_ORIGIN })
    expect(replay.status).toBe(412)
    expect(replay.headers.get("cache-control")).toBe("no-store")
    expect(replay.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)

    const response = await world.serve(
      `${world.workspaceA}/${fileId}/photo.png`,
      bearer(workspaceToken(world.userA, [world.workspaceA]))
    )
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("accepts a retry after a failed first PUT and finalizes it", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const token = tokenOf(prepared.uploadUrl)

    expect((await put(world, token, PNG_640x480.subarray(0, 10))).status).toBe(400)
    expect((await put(world, token, PNG_640x480)).status).toBe(204)
    expect((await put(world, token, PNG_640x480)).status).toBe(412)

    const { file } = await finalizeUpload(world.serviceDeps, {
      workspaceId: world.workspaceA,
      fileId: prepared.fileId,
    })
    expect(file).toMatchObject({ status: "ready", mimeType: "image/png", width: 640 })
  })

  it("answers a PUT racing an unpublished upload with a retryable 409, not 412", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const blobPath = join(world.blobStore.dir, prepared.storageKey)
    mkdirSync(dirname(blobPath), { recursive: true })
    writeFileSync(blobPath, PNG_640x480.subarray(0, 8))

    expect(await world.blobStore.head(prepared.storageKey)).toBeNull()
    const response = await put(world, tokenOf(prepared.uploadUrl), PNG_640x480, {
      origin: APP_ORIGIN,
    })
    expect(response.status).toBe(409)
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
  })

  it("is switched off when S3 storage is configured", async () => {
    const world = setup()
    const prepared = await world.prepare(world.workspaceA, { sizeBytes: PNG_640x480.length })
    const s3 = setup({ localBlobsDir: null })
    const token = tokenOf(prepared.uploadUrl)

    expect((await put(s3, token, PNG_640x480)).status).toBe(404)
    expect(
      (await s3.request(`/upload/${token}`, { method: "OPTIONS", headers: { origin: APP_ORIGIN } }))
        .status
    ).toBe(404)
  })
})

describe("node HTTP server", () => {
  const listen = async (world: World) => {
    const server = createNodeFilesServer(world.deps)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        })
    )
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it("round-trips health, upload, cookie exchange and serving over real HTTP", async () => {
    const world = setup()
    const base = await listen(world)

    const health = await fetch(`${base}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: "ok" })

    const prepared = await world.prepare(world.workspaceA, {
      sizeBytes: PDF.length,
      mimeType: "application/pdf",
      filename: "plan.pdf",
    })
    const uploadPath = new URL(prepared.uploadUrl).pathname

    const preflight = await fetch(`${base}${uploadPath}`, {
      method: "OPTIONS",
      headers: { origin: APP_ORIGIN, "access-control-request-method": "PUT" },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)

    const upload = await fetch(`${base}${uploadPath}`, {
      method: "PUT",
      headers: { origin: APP_ORIGIN, "content-type": "application/pdf" },
      body: PDF,
    })
    expect(upload.status).toBe(204)
    expect(upload.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    await finalizeUpload(world.serviceDeps, {
      workspaceId: world.workspaceA,
      fileId: prepared.fileId,
    })

    const exchange = await fetch(`${base}/auth/cookie`, {
      method: "POST",
      headers: { origin: APP_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ token: workspaceToken(world.userA, [world.workspaceA]) }),
    })
    expect(exchange.status).toBe(204)
    const [setCookie] = exchange.headers.getSetCookie()
    expect(setCookie).toMatch(new RegExp(`^${MEDIA_COOKIE_NAME}=`))
    expect(setCookie).not.toContain("Secure")
    expect(setCookie).not.toMatch(/domain=/i)

    const file = await fetch(`${base}/f/${world.workspaceA}/${prepared.fileId}/plan.pdf`, {
      headers: { cookie: setCookie!.split(";")[0]! },
    })
    expect(file.status).toBe(200)
    expect(file.headers.get("content-type")).toBe("application/pdf")
    expect(file.headers.get("content-disposition")).toMatch(/^inline/)
    expect(file.headers.get("content-security-policy")).toBe(PDF_CSP)
    expect(file.headers.get("content-length")).toBe(String(PDF.length))
    expect(await bytesOf(file)).toEqual(PDF)

    expect((await fetch(`${base}/sign-in`)).status).toBe(404)
    expect((await fetch(`${base}/api/trpc`)).status).toBe(404)
    expect(
      (await fetch(`${base}/f/${world.workspaceA}/${prepared.fileId}`)).status
    ).toBe(401)
  })

  it("marks the cookie Secure when a proxy says the request was https", async () => {
    const world = setup()
    const base = await listen(world)

    const exchange = await fetch(`${base}/auth/cookie`, {
      method: "POST",
      headers: {
        origin: APP_ORIGIN,
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ token: workspaceToken(world.userA, [world.workspaceA]) }),
    })
    expect(exchange.headers.getSetCookie()[0]).toContain("Secure")
  })
})

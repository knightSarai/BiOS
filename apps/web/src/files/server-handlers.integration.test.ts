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
  signMediaToken,
  UPLOAD_URL_TTL_SECONDS,
} from "@knight-os/server/services"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  handleAppOriginFileServe,
  handleFileGcPost,
  handleFileServe,
  handleLocalUploadPut,
  handleMediaCookieExchange,
  handleMediaCookieOptions,
  MEDIA_COOKIE_NAME,
  type AppOriginFileServeDeps,
  type FileGcDeps,
  type FileServeDeps,
} from "./server-handlers"

const SECRET = "server-handlers-test-secret"
const APP_ORIGIN = "https://app.bios.test"
const FILES_ORIGIN = "https://uploads.bios.test"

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

const setup = () => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  cleanups.push(() => registry.closeAll())
  const blobStore = createLocalBlobStore({
    dir: join(mkdtempSync(join(tmpdir(), "knight-os-blobs-")), "blobs"),
    secret: SECRET,
  })
  const workspaceA = uuidV7()
  const workspaceB = uuidV7()
  const userA = "user-a"
  const userB = "user-b"
  const memberships: Record<string, string[]> = {
    [userA]: [workspaceA],
    [userB]: [workspaceB],
  }
  const serviceDeps = { registry, blobStore, maxFileSizeBytes: 1024 * 1024 }

  const upload = async (
    workspaceId: string,
    options: { body?: Uint8Array<ArrayBuffer>; mimeType?: string; filename?: string; finalize?: boolean } = {}
  ) => {
    const body = options.body ?? PNG_640x480
    const prepared = await prepareUpload(serviceDeps, {
      workspaceId,
      userId: userA,
      filename: options.filename ?? "photo.png",
      mimeType: options.mimeType ?? "image/png",
      sizeBytes: body.length,
    })
    const token = prepared.uploadUrl.split("/").at(-1)!
    const put = await handleLocalUploadPut(
      new Request(`http://localhost${prepared.uploadUrl}`, { method: "PUT", body }),
      token,
      { localBlobsDir: blobStore.dir, secret: SECRET }
    )
    expect(put.status).toBe(204)
    if (options.finalize !== false) {
      await finalizeUpload(serviceDeps, { workspaceId, fileId: prepared.fileId })
    }
    return prepared
  }

  const serve = (
    path: string,
    options: { headers?: Record<string, string>; deps?: Partial<FileServeDeps> } = {}
  ) => {
    const url = new URL(`${FILES_ORIGIN}/f/${path}`)
    return handleFileServe(
      new Request(url, { headers: options.headers ?? {} }),
      url.pathname.slice("/f/".length),
      {
        registry,
        blobStore,
        secret: SECRET,
        listWorkspaceIds: (userId) => Promise.resolve(memberships[userId] ?? []),
        ...options.deps,
      }
    )
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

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
    registry,
    blobStore,
    serviceDeps,
    memberships,
    workspaceA,
    workspaceB,
    userA,
    userB,
    upload,
    serve,
    bearer,
    fileRow,
  }
}

const workspaceToken = (sub: string, ws: string[]) =>
  signMediaToken({ sub, ws }, SECRET).token

const exchangeCookie = async (token: string, origin = APP_ORIGIN) =>
  handleMediaCookieExchange(
    new Request(`${FILES_ORIGIN}/auth/cookie`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
    { appOrigin: APP_ORIGIN, secret: SECRET }
  )

const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

describe("file serving round trip", () => {
  it("serves an uploaded file with a Bearer token", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(`${world.workspaceA}/${fileId}/photo.png`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("content-length")).toBe(String(PNG_640x480.length))
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("serves through the bios_media cookie set by the exchange", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const exchange = await exchangeCookie(workspaceToken(world.userA, [world.workspaceA]))
    expect(exchange.status).toBe(204)
    const cookie = exchange.headers.get("set-cookie")!.split(";")[0]

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      headers: { cookie: `other=1; ${cookie}` },
    })
    expect(response.status).toBe(200)
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("serves same-origin requests from the signed-in session", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(`${world.workspaceA}/${fileId}/photo.png`, {
      deps: { sessionUserId: world.userA },
    })
    expect(response.status).toBe(200)
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })
})

describe("file serving access", () => {
  it("rejects anonymous requests with 401 and no-store", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(`${world.workspaceA}/${fileId}`)
    expect(response.status).toBe(401)
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("rejects a tampered Bearer token with 401", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const token = workspaceToken(world.userA, [world.workspaceA])

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      headers: world.bearer(`${token}x`),
      deps: { sessionUserId: world.userA },
    })
    expect(response.status).toBe(401)
  })

  it("keeps workspaces apart for tokens, cookies and sessions", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceB)
    const path = `${world.workspaceB}/${fileId}`
    const tokenForA = workspaceToken(world.userA, [world.workspaceA])

    const viaBearer = await world.serve(path, { headers: world.bearer(tokenForA) })
    expect(viaBearer.status).toBe(404)
    expect(viaBearer.headers.get("cache-control")).toBe("no-store")

    const viaCookie = await world.serve(path, {
      headers: { cookie: `${MEDIA_COOKIE_NAME}=${tokenForA}` },
    })
    expect(viaCookie.status).toBe(404)

    const viaSession = await world.serve(path, { deps: { sessionUserId: world.userA } })
    expect(viaSession.status).toBe(404)
  })

  it("lets the session serve a file when a stale cookie names another workspace", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      headers: { cookie: `${MEDIA_COOKIE_NAME}=${workspaceToken(world.userB, [world.workspaceB])}` },
      deps: { sessionUserId: world.userA },
    })
    expect(response.status).toBe(200)
  })

  it("limits a single-file token to its own file", async () => {
    const world = setup()
    const first = await world.upload(world.workspaceA)
    const second = await world.upload(world.workspaceA)
    const { token } = signMediaToken(
      { sub: world.userA, ws: [world.workspaceA], fileId: first.fileId, ttlSeconds: 60 },
      SECRET
    )

    const own = await world.serve(`${world.workspaceA}/${first.fileId}`, {
      headers: world.bearer(token),
    })
    expect(own.status).toBe(200)

    const other = await world.serve(`${world.workspaceA}/${second.fileId}`, {
      headers: world.bearer(token),
    })
    expect(other.status).toBe(404)
  })

  it("hides pending uploads", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA, { finalize: false })

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })
    expect(response.status).toBe(404)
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

    const response = await world.serve(`${world.workspaceA}/${fileId}`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })
    expect(response.status).toBe(200)
  })

  it("returns 404 for unknown files and malformed paths", async () => {
    const world = setup()
    const headers = world.bearer(workspaceToken(world.userA, [world.workspaceA]))

    expect((await world.serve(`${world.workspaceA}/${uuidV7()}`, { headers })).status).toBe(404)
    expect((await world.serve(`${world.workspaceA}`, { headers })).status).toBe(404)
    expect((await world.serve(`${world.workspaceA}/a/b/c`, { headers })).status).toBe(404)
    expect((await world.serve(`${world.workspaceA}//name.png`, { headers })).status).toBe(404)
  })
})

describe("app-origin file route", () => {
  const serveOnApp = (
    world: ReturnType<typeof setup>,
    url: string,
    options: { headers?: Record<string, string>; deps?: Partial<AppOriginFileServeDeps> } = {}
  ) => {
    const parsed = new URL(url)
    return handleAppOriginFileServe(
      new Request(parsed, { headers: options.headers ?? {} }),
      decodeURIComponent(parsed.pathname.slice("/api/files/".length)),
      {
        registry: world.registry,
        blobStore: world.blobStore,
        secret: SECRET,
        listWorkspaceIds: (userId) => Promise.resolve(world.memberships[userId] ?? []),
        filesBaseUrl: FILES_ORIGIN,
        ...options.deps,
      }
    )
  }

  it("redirects to the files host instead of serving bytes when one is configured", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA, { body: PDF, mimeType: "application/pdf", filename: "plan.pdf" })

    const response = await serveOnApp(
      world,
      `${APP_ORIGIN}/api/files/${world.workspaceA}/${fileId}/plan.pdf`,
      { deps: { sessionUserId: world.userA } }
    )

    expect(response.status).toBe(302)
    expect(response.headers.get("location")).toBe(
      `${FILES_ORIGIN}/f/${world.workspaceA}/${fileId}/plan.pdf`
    )
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("content-type")).toBeNull()
    expect(response.headers.get("content-disposition")).toBeNull()
    expect(response.body).toBeNull()
  })

  it("answers every caller and every id with the same redirect", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceB)
    const unknownId = uuidV7()
    const expectRedirect = async (
      path: string,
      deps: Partial<AppOriginFileServeDeps>,
      headers: Record<string, string> = {}
    ) => {
      const response = await serveOnApp(world, `${APP_ORIGIN}/api/files/${path}`, { deps, headers })
      expect(response.status).toBe(302)
      expect(response.headers.get("location")).toBe(`${FILES_ORIGIN}/f/${path}`)
    }

    await expectRedirect(`${world.workspaceB}/${fileId}`, {})
    await expectRedirect(`${world.workspaceB}/${fileId}`, { sessionUserId: world.userA })
    await expectRedirect(`${world.workspaceB}/${unknownId}`, {})
    await expectRedirect(
      `${world.workspaceB}/${fileId}`,
      {},
      world.bearer(workspaceToken(world.userB, [world.workspaceB]))
    )
  })

  it("keeps ?download=1 and drops every other query parameter", async () => {
    const world = setup()
    const response = await serveOnApp(
      world,
      `${APP_ORIGIN}/api/files/ws-1/file-1/plan.pdf?token=secret&download=1&next=https://evil.test`
    )

    expect(response.headers.get("location")).toBe(`${FILES_ORIGIN}/f/ws-1/file-1/plan.pdf?download=1`)
  })

  it("builds the target only from the configured files host", async () => {
    const world = setup()
    const steer = async (url: string, headers: Record<string, string> = {}) => {
      const response = await serveOnApp(world, url, { headers })
      const location = response.headers.get("location")
      return { status: response.status, location: location === null ? null : new URL(location) }
    }

    const viaHost = await steer(`https://evil.test/api/files/ws-1/file-1/a.png`, {
      host: "evil.test",
      "x-forwarded-host": "evil.test",
    })
    expect(viaHost.location?.origin).toBe(FILES_ORIGIN)

    for (const filename of ["@evil.test", "%5C%5Cevil.test", "a%3F.png%23x", "%2e%2e.png"]) {
      const { status, location } = await steer(`${APP_ORIGIN}/api/files/ws-1/file-1/${filename}`)
      expect(status).toBe(302)
      expect(location?.origin).toBe(FILES_ORIGIN)
      expect(location?.pathname.startsWith("/f/ws-1/file-1")).toBe(true)
      expect(location?.search).toBe("")
      expect(location?.hash).toBe("")
    }

    for (const path of [
      "%2F%2Fevil.test",
      "ws-1/file-1/%2F%2Fevil.test",
      "ws-1/..%2F..%2Fevil.test",
      "https:%2F%2Fevil.test%2Fx",
      "ws-1/file-1/%2e%2e",
      "ws-1/file-1/.",
    ]) {
      expect((await steer(`${APP_ORIGIN}/api/files/${path}`)).status).toBe(404)
    }
  })

  it("normalizes a trailing slash on the configured files host", async () => {
    const world = setup()
    const response = await serveOnApp(world, `${APP_ORIGIN}/api/files/ws-1/file-1`, {
      deps: { filesBaseUrl: `${FILES_ORIGIN}/` },
    })

    expect(response.headers.get("location")).toBe(`${FILES_ORIGIN}/f/ws-1/file-1`)
  })

  it("keeps serving from the app origin with the session when no files host is configured", async () => {
    const world = setup()
    const { fileId } = await world.upload(world.workspaceA)
    const url = `${APP_ORIGIN}/api/files/${world.workspaceA}/${fileId}/photo.png`

    const signedIn = await serveOnApp(world, url, {
      deps: { filesBaseUrl: null, sessionUserId: world.userA },
    })
    expect(signedIn.status).toBe(200)
    expect(signedIn.headers.get("location")).toBeNull()
    expect(await bytesOf(signedIn)).toEqual(PNG_640x480)

    const anonymous = await serveOnApp(world, url, { deps: { filesBaseUrl: null } })
    expect(anonymous.status).toBe(401)
  })
})

describe("file serving headers", () => {
  const fetchAs = async (
    world: ReturnType<typeof setup>,
    options: { body: Uint8Array<ArrayBuffer>; mimeType: string; filename: string },
    query = ""
  ) => {
    const { fileId } = await world.upload(world.workspaceA, options)
    return world.serve(`${world.workspaceA}/${fileId}/${options.filename}${query}`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })
  }

  const png = { body: PNG_640x480, mimeType: "image/png", filename: "photo.png" }
  const pdf = { body: PDF, mimeType: "application/pdf", filename: "plan.pdf" }

  it("shows raster images inline in a sandbox", async () => {
    const response = await fetchAs(setup(), png)
    expect(response.headers.get("content-disposition")).toMatch(/^inline/)
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable")
  })

  it("shows PDFs inline without a sandbox so the viewer works", async () => {
    const response = await fetchAs(setup(), pdf)
    expect(response.headers.get("content-type")).toBe("application/pdf")
    expect(response.headers.get("content-disposition")).toMatch(/^inline/)
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; object-src 'self'"
    )
  })

  it("downloads images and PDFs with ?download=1", async () => {
    const world = setup()
    const image = await fetchAs(world, png, "?download=1")
    expect(image.headers.get("content-disposition")).toMatch(/^attachment; filename="photo.png"/)
    const document = await fetchAs(world, pdf, "?download=1")
    expect(document.headers.get("content-disposition")).toMatch(/^attachment; filename="plan.pdf"/)
  })

  it("downloads HTML disguised as a PNG in a sandbox", async () => {
    const response = await fetchAs(setup(), {
      body: HTML,
      mimeType: "image/png",
      filename: "cat.png",
    })
    expect(response.headers.get("content-type")).toBe("application/octet-stream")
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/)
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
  })

  it("serves a declared script as an opaque download while the row keeps its type", async () => {
    const world = setup()
    const script = new TextEncoder().encode("document.title = 'pwned'\n")
    const { fileId } = await world.upload(world.workspaceA, {
      body: script,
      mimeType: "text/javascript",
      filename: "app.js",
    })

    const response = await world.serve(`${world.workspaceA}/${fileId}/app.js`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/octet-stream")
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="app.js"/)
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
    expect(await bytesOf(response)).toEqual(script)
    expect((await world.fileRow(world.workspaceA, fileId))?.mimeType).toBe("text/javascript")
  })
})

describe("media cookie exchange", () => {
  it("answers the preflight for the app origin only", () => {
    const preflight = (origin: string | null) =>
      handleMediaCookieOptions(
        new Request(`${FILES_ORIGIN}/auth/cookie`, {
          method: "OPTIONS",
          headers: origin === null ? {} : { origin },
        }),
        { appOrigin: APP_ORIGIN }
      )

    const allowed = preflight(APP_ORIGIN)
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true")
    expect(allowed.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS")
    expect(allowed.headers.get("vary")).toBe("Origin")

    expect(preflight("https://evil.test").status).toBe(403)
    expect(preflight(null).status).toBe(403)
  })

  it("sets a host-only HttpOnly cookie for the app origin", async () => {
    const response = await exchangeCookie(workspaceToken("user-a", ["ws-a"]))

    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN)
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

  it("refuses other origins, bad tokens and single-file tokens", async () => {
    const token = workspaceToken("user-a", ["ws-a"])
    expect((await exchangeCookie(token, "https://evil.test")).status).toBe(403)
    expect((await exchangeCookie(`${token}x`)).status).toBe(401)

    const singleFile = signMediaToken(
      { sub: "user-a", ws: ["ws-a"], fileId: "file-1", ttlSeconds: 60 },
      SECRET
    ).token
    expect((await exchangeCookie(singleFile)).status).toBe(400)
  })

  it("refuses a token carrying cookie attributes after its signature", async () => {
    const token = workspaceToken("user-a", ["ws-a"])
    const response = await exchangeCookie(`${token}=; Max-Age=99999999; SameSite=None; Path=/f`)

    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })
})

describe("local upload receiver", () => {
  const prepare = async (world: ReturnType<typeof setup>, sizeBytes: number) => {
    const prepared = await prepareUpload(
      { registry: world.registry, blobStore: world.blobStore },
      {
        workspaceId: world.workspaceA,
        userId: world.userA,
        filename: "photo.png",
        mimeType: "image/png",
        sizeBytes,
      }
    )
    return { token: prepared.uploadUrl.split("/").at(-1)!, storageKey: prepared.storageKey }
  }

  const put = (token: string, body: Uint8Array<ArrayBuffer>, deps: Parameters<typeof handleLocalUploadPut>[2]) =>
    handleLocalUploadPut(
      new Request(`http://localhost/api/files/upload/${token}`, { method: "PUT", body }),
      token,
      deps
    )

  it("rejects a body that does not match the prepared size", async () => {
    const world = setup()
    const { token, storageKey } = await prepare(world, PNG_640x480.length)

    const response = await put(token, PNG_640x480.subarray(0, 10), {
      localBlobsDir: world.blobStore.dir,
      secret: SECRET,
    })
    expect(response.status).toBe(400)
    expect(await world.blobStore.head(storageKey)).toBeNull()
  })

  it("rejects tampered, foreign and expired tokens", async () => {
    const world = setup()
    const { token } = await prepare(world, PNG_640x480.length)
    const deps = { localBlobsDir: world.blobStore.dir, secret: SECRET }

    expect((await put(`${token}x`, PNG_640x480, deps)).status).toBe(401)
    expect((await put(token, PNG_640x480, { ...deps, secret: "other" })).status).toBe(401)

    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(addSeconds(parseUtc(now()), UPLOAD_URL_TTL_SECONDS + 1))
    expect((await put(token, PNG_640x480, deps)).status).toBe(401)
  })

  it("refuses to replace a finalized upload through its still-valid URL", async () => {
    const world = setup()
    const { fileId, uploadUrl } = await world.upload(world.workspaceA)
    const token = uploadUrl.split("/").at(-1)!
    const sameLengthHtml = new Uint8Array(PNG_640x480.length).fill(0x20)
    sameLengthHtml.set(HTML.subarray(0, PNG_640x480.length))

    const replay = await put(token, sameLengthHtml, {
      localBlobsDir: world.blobStore.dir,
      secret: SECRET,
    })
    expect(replay.status).toBe(409)
    expect(replay.headers.get("cache-control")).toBe("no-store")

    const response = await world.serve(`${world.workspaceA}/${fileId}/photo.png`, {
      headers: world.bearer(workspaceToken(world.userA, [world.workspaceA])),
    })
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(await bytesOf(response)).toEqual(PNG_640x480)
  })

  it("accepts a retry after a failed first PUT and finalizes it", async () => {
    const world = setup()
    const { token, storageKey } = await prepare(world, PNG_640x480.length)
    const deps = { localBlobsDir: world.blobStore.dir, secret: SECRET }

    expect((await put(token, PNG_640x480.subarray(0, 10), deps)).status).toBe(400)
    expect((await put(token, PNG_640x480, deps)).status).toBe(204)
    expect((await put(token, PNG_640x480, deps)).status).toBe(409)

    const fileId = storageKey.split("/").at(-1)!
    const { file } = await finalizeUpload(world.serviceDeps, {
      workspaceId: world.workspaceA,
      fileId,
    })
    expect(file).toMatchObject({ status: "ready", mimeType: "image/png", width: 640 })
  })

  it("is switched off when S3 storage is configured", async () => {
    const world = setup()
    const { token } = await prepare(world, PNG_640x480.length)

    expect((await put(token, PNG_640x480, { localBlobsDir: null, secret: SECRET })).status).toBe(
      404
    )
  })
})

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

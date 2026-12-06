import { now } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError } from "@knight-os/core/errors"
import {
  BlobAlreadyExistsError,
  blobStore as defaultBlobStore,
  canAccessFile,
  fileServingPolicy,
  OCTET_STREAM,
  receiveLocalUpload,
  resolveBlobsDir,
  resolveFilesSigningSecret,
  verifyLocalUploadToken,
  verifyMediaToken,
  type BlobStore,
  type ByteRange,
} from "@knight-os/server/files-server"
import { z } from "zod"

export const MEDIA_COOKIE_NAME = "bios_media"

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/
const NO_STORE = { "Cache-Control": "no-store" } as const

type Headers = Record<string, string>

const status = (code: number, headers: Headers = {}) =>
  new Response(null, { status: code, headers: { ...NO_STORE, ...headers } })

const notAllowed = (allow: string) => status(405, { Allow: allow })

const nowUnixSeconds = () => Math.floor(now().getTime() / 1000)

type AppOriginEnv = { APP_ORIGIN?: string; BETTER_AUTH_URL?: string }

export const resolveAppOrigin = (env: AppOriginEnv = process.env) =>
  new URL(
    env.APP_ORIGIN?.trim() || env.BETTER_AUTH_URL?.trim() || "http://app.bios.localhost:3000"
  ).origin

const defaultLocalBlobsDir = () => (process.env.S3_BUCKET?.trim() ? null : resolveBlobsDir())

export type FilesHandlerDeps = {
  blobStore?: BlobStore
  secret?: string
  appOrigin?: string
  // Null when S3 storage is configured: uploads then go straight to the bucket.
  localBlobsDir?: string | null
  secureCookies?: boolean
}

type ResolvedDeps = {
  blobStore: BlobStore
  secret: string
  appOrigin: string
  localBlobsDir: string | null
  secureCookies: boolean | undefined
}

const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

export const parseFileSplat = (splat: string) => {
  const segments = splat.split("/").map(decodeSegment)
  if (segments.length < 2 || segments.length > 3) return null
  if (segments.some((segment) => segment === null)) return null
  const [workspaceId, fileId, filename] = segments as [string, string, string | undefined]
  if (!ID_SEGMENT.test(workspaceId) || !ID_SEGMENT.test(fileId)) return null
  if (
    filename !== undefined &&
    (filename.length === 0 || filename === "." || filename === ".." || filename.includes("/"))
  ) {
    return null
  }
  return { workspaceId, fileId, filename }
}

const bearerToken = (request: Request) => {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")
  return match ? match[1].trim() : null
}

export const readCookie = (request: Request, name: string) => {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = part.indexOf("=")
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    const value = part.slice(separator + 1).trim()
    return value.length > 0 ? value : null
  }
  return null
}

type Access = "granted" | "forbidden" | "unauthenticated"

const resolveAccess = (
  request: Request,
  target: { workspaceId: string; fileId: string },
  secret: string
): Access => {
  const token = bearerToken(request) ?? readCookie(request, MEDIA_COOKIE_NAME)
  if (token === null) return "unauthenticated"
  const payload = verifyMediaToken(token, secret)
  if (!payload) return "unauthenticated"
  return canAccessFile(payload, target.workspaceId, target.fileId) ? "granted" : "forbidden"
}

// Mirrors fileStorageKey in @knight-os/data, which this server must not import.
const storageKeyOf = (target: { workspaceId: string; fileId: string }) =>
  `ws-${target.workspaceId}/${target.fileId}`

type RangeRequest =
  | { kind: "whole" }
  | { kind: "part"; range: ByteRange }
  | { kind: "unsatisfiable" }

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/

// One range only; a multi-range or malformed header is ignored and the whole file is sent.
export const parseRangeHeader = (header: string | null, totalBytes: number): RangeRequest => {
  if (header === null) return { kind: "whole" }
  const match = SINGLE_RANGE.exec(header.trim())
  if (!match) return { kind: "whole" }
  const [, startText = "", endText = ""] = match
  if (startText === "" && endText === "") return { kind: "whole" }
  const last = totalBytes - 1

  if (startText === "") {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix)) return { kind: "whole" }
    if (suffix === 0 || totalBytes === 0) return { kind: "unsatisfiable" }
    return { kind: "part", range: { start: Math.max(0, totalBytes - suffix), end: last } }
  }

  const start = Number(startText)
  const end = endText === "" ? null : Number(endText)
  if (!Number.isSafeInteger(start)) return { kind: "whole" }
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) return { kind: "whole" }
  if (start >= totalBytes) return { kind: "unsatisfiable" }
  return { kind: "part", range: { start, end: Math.min(end ?? last, last) } }
}

const servingHeadersOf = (
  request: Request,
  meta: { contentType?: string | undefined; filename?: string | undefined }
) => {
  const { headers } = fileServingPolicy(meta.contentType ?? OCTET_STREAM, {
    download: new URL(request.url).searchParams.get("download") === "1",
    filename: meta.filename,
    isolatedOrigin: true,
  })
  return { ...headers, "Accept-Ranges": "bytes" }
}

const discard = (stream: { body: ReadableStream<Uint8Array> }) =>
  stream.body.cancel().catch(() => undefined)

const handleFileServe = async (request: Request, splat: string, deps: ResolvedDeps) => {
  const target = parseFileSplat(splat)
  if (!target) return status(404)

  const access = resolveAccess(request, target, deps.secret)
  if (access === "unauthenticated") return status(401)
  if (access === "forbidden") return status(404)

  const key = storageKeyOf(target)
  const rangeHeader = request.headers.get("range")

  // Only HEAD and ranged reads need the size up front; a plain GET learns it from the stream.
  if (request.method.toUpperCase() === "HEAD" || rangeHeader !== null) {
    const head = await deps.blobStore.head(key)
    if (!head?.ready) return status(404)
    const headers = servingHeadersOf(request, head)

    if (request.method.toUpperCase() === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { ...headers, "Content-Length": String(head.sizeBytes) },
      })
    }

    const requested = parseRangeHeader(rangeHeader, head.sizeBytes)
    if (requested.kind === "unsatisfiable") {
      return status(416, { "Accept-Ranges": "bytes", "Content-Range": `bytes */${head.sizeBytes}` })
    }
    if (requested.kind === "part") {
      const { start, end } = requested.range
      const stream = await deps.blobStore.getStream(key, requested.range)
      if (!stream) return status(404)
      if (!stream.ready) {
        await discard(stream)
        return status(404)
      }
      return new Response(stream.body, {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${head.sizeBytes}`,
          "Content-Length": String(end - start + 1),
        },
      })
    }
  }

  const stream = await deps.blobStore.getStream(key)
  if (!stream) return status(404)
  if (!stream.ready) {
    await discard(stream)
    return status(404)
  }
  return new Response(stream.body, {
    status: 200,
    headers: { ...servingHeadersOf(request, stream), "Content-Length": String(stream.sizeBytes) },
  })
}

const matchingOrigin = (request: Request, appOrigin: string) =>
  request.headers.get("origin") === appOrigin ? appOrigin : null

const cookieCors = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  Vary: "Origin",
})

const cookieBodySchema = z.object({ token: z.string().min(1) })

export const MAX_COOKIE_BODY_BYTES = 8192

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large")
    this.name = "BodyTooLargeError"
  }
}

// The exchange is reachable before any auth check, so it never buffers more than a token's worth.
const readCappedText = async (request: Request, maxBytes: number) => {
  const declared = Number(request.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError()
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > maxBytes) throw new BodyTooLargeError()
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// Host-only on purpose: no Domain attribute, so the cookie never reaches the app's host.
const mediaCookie = (value: string, maxAge: number, secure: boolean) =>
  [
    `${MEDIA_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ")

const isSecureRequest = (request: Request, deps: ResolvedDeps) =>
  deps.secureCookies ??
  (new URL(request.url).protocol === "https:" ||
    request.headers.get("x-forwarded-proto") === "https" ||
    process.env.NODE_ENV === "production")

const handleCookieOptions = (request: Request, deps: ResolvedDeps) => {
  const origin = matchingOrigin(request, deps.appOrigin)
  return origin === null ? status(403) : status(204, cookieCors(origin))
}

const handleCookieExchange = async (request: Request, deps: ResolvedDeps) => {
  const origin = matchingOrigin(request, deps.appOrigin)
  if (origin === null) return status(403)
  const cors = cookieCors(origin)

  let text: string
  try {
    text = await readCappedText(request, MAX_COOKIE_BODY_BYTES)
  } catch (error) {
    if (error instanceof BodyTooLargeError) return status(413, cors)
    throw error
  }
  const body = cookieBodySchema.safeParse(parseJson(text))
  if (!body.success) return status(400, cors)

  const payload = verifyMediaToken(body.data.token, deps.secret)
  if (!payload) return status(401, cors)
  if (payload.fileId !== undefined) return status(400, cors)

  const maxAge = Math.max(1, payload.exp - nowUnixSeconds())
  const cookie = mediaCookie(body.data.token, maxAge, isSecureRequest(request, deps))
  return status(204, { ...cors, "Set-Cookie": cookie })
}

// Sign-out calls this so the browser drops the cookie before its token would expire.
const handleCookieDelete = (request: Request, deps: ResolvedDeps) => {
  const origin = matchingOrigin(request, deps.appOrigin)
  if (origin === null) return status(403)
  const cookie = mediaCookie("", 0, isSecureRequest(request, deps))
  return status(204, { ...cookieCors(origin), "Set-Cookie": cookie })
}

const uploadCors = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  Vary: "Origin",
})

const handleUploadOptions = (request: Request, deps: ResolvedDeps) => {
  if (deps.localBlobsDir === null) return status(404)
  const origin = matchingOrigin(request, deps.appOrigin)
  if (origin === null) return status(403)
  return status(204, {
    ...uploadCors(origin),
    "Access-Control-Allow-Methods": "PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Content-Length, If-None-Match",
  })
}

// Browsers PUT from the app origin; curl and MCP clients send no Origin and still get through.
const handleUploadPut = async (request: Request, token: string, deps: ResolvedDeps) => {
  const blobsDir = deps.localBlobsDir
  if (blobsDir === null) return status(404)

  const requestOrigin = request.headers.get("origin")
  if (requestOrigin !== null && requestOrigin !== deps.appOrigin) return status(403)
  const cors = requestOrigin === null ? {} : uploadCors(requestOrigin)

  const payload = verifyLocalUploadToken(token, deps.secret)
  if (!payload) return status(401, cors)

  try {
    await receiveLocalUpload(blobsDir, payload, request.body ?? new Uint8Array())
  } catch (error) {
    // The same answer S3 gives a second If-None-Match PUT, so clients handle one status.
    if (error instanceof BlobAlreadyExistsError) return status(412, cors)
    // Another PUT is still publishing these bytes; a retry settles it either way.
    if (error instanceof ConflictError) return status(409, cors)
    if (error instanceof BadRequestError) return status(400, cors)
    throw error
  }
  return status(204, cors)
}

const health = () =>
  new Response(JSON.stringify({ status: "ok" }), {
    status: 200,
    headers: { ...NO_STORE, "Content-Type": "application/json" },
  })

const UPLOAD_TOKEN = /^[A-Za-z0-9_.-]{1,4096}$/

export const createFilesFetchHandler = (deps: FilesHandlerDeps = {}) => {
  const resolved: ResolvedDeps = {
    blobStore: deps.blobStore ?? defaultBlobStore,
    secret: deps.secret ?? resolveFilesSigningSecret(),
    appOrigin: deps.appOrigin ?? resolveAppOrigin(),
    localBlobsDir: deps.localBlobsDir === undefined ? defaultLocalBlobsDir() : deps.localBlobsDir,
    secureCookies: deps.secureCookies,
  }

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url)
    const method = request.method.toUpperCase()

    if (pathname === "/health") {
      return method === "GET" ? health() : notAllowed("GET")
    }

    if (pathname.startsWith("/f/")) {
      return method === "GET" || method === "HEAD"
        ? handleFileServe(request, pathname.slice("/f/".length), resolved)
        : notAllowed("GET, HEAD")
    }

    if (pathname === "/auth/cookie") {
      if (method === "OPTIONS") return handleCookieOptions(request, resolved)
      if (method === "POST") return handleCookieExchange(request, resolved)
      if (method === "DELETE") return handleCookieDelete(request, resolved)
      return notAllowed("POST, DELETE, OPTIONS")
    }

    if (pathname.startsWith("/upload/")) {
      const token = pathname.slice("/upload/".length)
      if (!UPLOAD_TOKEN.test(token)) return status(404)
      if (method === "OPTIONS") return handleUploadOptions(request, resolved)
      if (method === "PUT") return handleUploadPut(request, token, resolved)
      return notAllowed("PUT, OPTIONS")
    }

    return status(404)
  }
}

export type FilesFetchHandler = ReturnType<typeof createFilesFetchHandler>

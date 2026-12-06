import { now } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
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

const handleFileServe = async (request: Request, splat: string, deps: ResolvedDeps) => {
  const target = parseFileSplat(splat)
  if (!target) return status(404)

  const access = resolveAccess(request, target, deps.secret)
  if (access === "unauthenticated") return status(401)
  if (access === "forbidden") return status(404)

  const stream = await deps.blobStore.getStream(storageKeyOf(target))
  if (!stream) return status(404)
  if (!stream.ready) {
    await stream.body.cancel().catch(() => undefined)
    return status(404)
  }

  const { headers } = fileServingPolicy(stream.contentType ?? OCTET_STREAM, {
    download: new URL(request.url).searchParams.get("download") === "1",
    filename: stream.filename,
    isolatedOrigin: true,
  })
  return new Response(stream.body, {
    status: 200,
    headers: { ...headers, "Content-Length": String(stream.sizeBytes) },
  })
}

const matchingOrigin = (request: Request, appOrigin: string) =>
  request.headers.get("origin") === appOrigin ? appOrigin : null

const cookieCors = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  Vary: "Origin",
})

const cookieBodySchema = z.object({ token: z.string().min(1) })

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

  const body = cookieBodySchema.safeParse(await request.json().catch(() => null))
  if (!body.success) return status(400, cors)

  const payload = verifyMediaToken(body.data.token, deps.secret)
  if (!payload) return status(401, cors)
  if (payload.fileId !== undefined) return status(400, cors)

  const maxAge = Math.max(1, payload.exp - nowUnixSeconds())
  // Host-only on purpose: no Domain attribute, so the cookie never reaches the app's host.
  const cookie = [
    `${MEDIA_COOKIE_NAME}=${body.data.token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(isSecureRequest(request, deps) ? ["Secure"] : []),
  ].join("; ")

  return status(204, { ...cors, "Set-Cookie": cookie })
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
    "Access-Control-Allow-Headers": "Content-Type, Content-Length",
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
    if (error instanceof BlobAlreadyExistsError) return status(409, cors)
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
      return method === "GET"
        ? handleFileServe(request, pathname.slice("/f/".length), resolved)
        : notAllowed("GET")
    }

    if (pathname === "/auth/cookie") {
      if (method === "OPTIONS") return handleCookieOptions(request, resolved)
      if (method === "POST") return handleCookieExchange(request, resolved)
      return notAllowed("POST, OPTIONS")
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

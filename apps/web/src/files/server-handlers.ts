import { timingSafeEqual } from "node:crypto"
import {
  listUserWorkspaces,
  listWorkspacesWithOwners,
} from "@knight-os/auth/data-access"
import { getAppBaseUrl } from "@knight-os/auth/utils"
import { now } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { createUseCaseContext } from "@knight-os/data"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "@knight-os/server/db/workspace-registry"
import {
  BlobAlreadyExistsError,
  blobStore as defaultBlobStore,
  canAccessFile,
  fileServingPolicy,
  logger,
  receiveLocalUpload,
  resolveBlobsDir,
  resolveFilesBaseUrl,
  resolveFilesSigningSecret,
  runWorkspaceFileGc,
  verifyLocalUploadToken,
  verifyMediaToken,
  type BlobStore,
  type MediaTokenPayload,
  type WorkspaceFileGcResult,
} from "@knight-os/server/services"
import { z } from "zod"
import { buildFileUrl } from "./file-url"

export const MEDIA_COOKIE_NAME = "bios_media"

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/
const NO_STORE = { "Cache-Control": "no-store" } as const

const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(null, { status: code, headers: { ...NO_STORE, ...headers } })

const nowUnixSeconds = () => Math.floor(now().getTime() / 1000)

export type FileServeDeps = {
  registry?: Pick<WorkspaceRegistry, "acquire">
  blobStore?: BlobStore
  secret?: string
  sessionUserId?: string | null
  listWorkspaceIds?: (userId: string) => Promise<readonly string[]>
}

const listMemberWorkspaceIds = async (userId: string) =>
  (await listUserWorkspaces(userId)).map((workspace) => workspace.id)

export const parseFileSplat = (splat: string) => {
  const segments = splat.split("/")
  if (segments.length < 2 || segments.length > 3) return null
  const [workspaceId, fileId, filename] = segments as [string, string, string | undefined]
  if (!ID_SEGMENT.test(workspaceId) || !ID_SEGMENT.test(fileId)) return null
  if (filename !== undefined && (filename.length === 0 || filename === "." || filename === "..")) {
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

const resolveAccess = async (
  request: Request,
  target: { workspaceId: string; fileId: string },
  deps: FileServeDeps,
  secret: string
): Promise<Access> => {
  const allows = (payload: MediaTokenPayload) =>
    canAccessFile(payload, target.workspaceId, target.fileId)

  const bearer = bearerToken(request)
  if (bearer !== null) {
    const payload = verifyMediaToken(bearer, secret)
    if (!payload) return "unauthenticated"
    return allows(payload) ? "granted" : "forbidden"
  }

  const cookie = readCookie(request, MEDIA_COOKIE_NAME)
  const cookiePayload = cookie === null ? null : verifyMediaToken(cookie, secret)
  if (cookiePayload && allows(cookiePayload)) return "granted"

  const sessionUserId = deps.sessionUserId ?? null
  if (sessionUserId !== null) {
    const workspaceIds = await (deps.listWorkspaceIds ?? listMemberWorkspaceIds)(sessionUserId)
    return workspaceIds.includes(target.workspaceId) ? "granted" : "forbidden"
  }

  return cookiePayload ? "forbidden" : "unauthenticated"
}

export const handleFileServe = async (
  request: Request,
  splat: string,
  deps: FileServeDeps = {}
) => {
  const target = parseFileSplat(splat)
  if (!target) return status(404)

  const secret = deps.secret ?? resolveFilesSigningSecret()
  const access = await resolveAccess(request, target, deps, secret)
  if (access === "unauthenticated") return status(401)
  if (access === "forbidden") return status(404)

  // The lease covers only the row read, so a slow download never pins the workspace open.
  const { database, release } = await (deps.registry ?? workspaceRegistry).acquire(
    target.workspaceId
  )
  let row
  try {
    const ctx = createUseCaseContext({
      workspaceId: target.workspaceId,
      db: database.db,
      withTransaction: database.withTransaction,
    })
    row = await ctx.repos.files.byIdIncludingDeleted(target.fileId)
  } finally {
    release()
  }
  if (!row || row.status !== "ready") return status(404)

  const stream = await (deps.blobStore ?? defaultBlobStore).getStream(row.storageKey)
  if (!stream) return status(404)

  const { headers } = fileServingPolicy(row.mimeType, {
    download: new URL(request.url).searchParams.get("download") === "1",
    filename: row.filename,
  })
  return new Response(stream.body, {
    status: 200,
    headers: { ...headers, "Content-Length": String(stream.sizeBytes) },
  })
}

export type AppOriginFileServeDeps = FileServeDeps & { filesBaseUrl?: string | null }

// With a files host configured, the app origin never serves bytes: an inline PDF here would run with the app's origin.
// Redirecting before auth answers every id the same way, so it reveals nothing about which files exist.
export const handleAppOriginFileServe = async (
  request: Request,
  splat: string,
  deps: AppOriginFileServeDeps = {}
) => {
  const filesBaseUrl = deps.filesBaseUrl === undefined ? resolveFilesBaseUrl() : deps.filesBaseUrl
  if (filesBaseUrl === null) return handleFileServe(request, splat, deps)

  const target = parseFileSplat(splat)
  if (!target) return status(404)
  const location = buildFileUrl({
    baseUrl: filesBaseUrl,
    workspaceId: target.workspaceId,
    fileId: target.fileId,
    ...(target.filename !== undefined && { filename: target.filename }),
    download: new URL(request.url).searchParams.get("download") === "1",
  })
  return status(302, { Location: location })
}

export type MediaCookieDeps = {
  appOrigin?: string
  secret?: string
  secure?: boolean
}

const allowedOrigin = (deps: MediaCookieDeps) =>
  deps.appOrigin ?? new URL(getAppBaseUrl()).origin

const corsHeaders = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  Vary: "Origin",
})

const matchingOrigin = (request: Request, deps: MediaCookieDeps) => {
  const origin = request.headers.get("origin")
  const expected = allowedOrigin(deps)
  return origin !== null && origin === expected ? expected : null
}

export const handleMediaCookieOptions = (request: Request, deps: MediaCookieDeps = {}) => {
  const origin = matchingOrigin(request, deps)
  if (origin === null) return status(403)
  return status(204, corsHeaders(origin))
}

const cookieBodySchema = z.object({ token: z.string().min(1) })

const isSecureRequest = (request: Request, deps: MediaCookieDeps) =>
  deps.secure ??
  (new URL(request.url).protocol === "https:" || process.env.NODE_ENV === "production")

export const handleMediaCookieExchange = async (
  request: Request,
  deps: MediaCookieDeps = {}
) => {
  const origin = matchingOrigin(request, deps)
  if (origin === null) return status(403)
  const cors = corsHeaders(origin)

  const body = cookieBodySchema.safeParse(await request.json().catch(() => null))
  if (!body.success) return status(400, cors)

  const payload = verifyMediaToken(body.data.token, deps.secret ?? resolveFilesSigningSecret())
  if (!payload) return status(401, cors)
  if (payload.fileId !== undefined) return status(400, cors)

  const maxAge = Math.max(1, payload.exp - nowUnixSeconds())
  // Host-only on purpose: no Domain attribute, so the cookie never reaches app.<domain>.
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

export type LocalUploadDeps = {
  localBlobsDir?: string | null
  secret?: string
}

const defaultLocalBlobsDir = () => (process.env.S3_BUCKET?.trim() ? null : resolveBlobsDir())

export const handleLocalUploadPut = async (
  request: Request,
  token: string,
  deps: LocalUploadDeps = {}
) => {
  const blobsDir = deps.localBlobsDir === undefined ? defaultLocalBlobsDir() : deps.localBlobsDir
  if (blobsDir === null) return status(404)

  const payload = verifyLocalUploadToken(token, deps.secret ?? resolveFilesSigningSecret())
  if (!payload) return status(401)

  try {
    await receiveLocalUpload(blobsDir, payload, request.body ?? new Uint8Array())
  } catch (error) {
    if (error instanceof BlobAlreadyExistsError) return status(409)
    if (error instanceof BadRequestError) return status(400)
    throw error
  }
  return status(204)
}

export type FileGcDeps = {
  registry?: Pick<WorkspaceRegistry, "acquire">
  blobStore?: BlobStore
  gcSecret?: string | null
  sessionUserRole?: string | null
  listWorkspaceIds?: () => Promise<readonly string[]>
}

type FileGcOutcome = WorkspaceFileGcResult | { workspaceId: string; error: string }

const resolveGcSecret = () => process.env.FILES_GC_SECRET?.trim() || null

const secretMatches = (given: string, expected: string) => {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

type GcAccess = "granted" | "forbidden" | "unauthenticated"

const resolveGcAccess = (request: Request, deps: FileGcDeps): GcAccess => {
  const secret = deps.gcSecret === undefined ? resolveGcSecret() : deps.gcSecret
  const bearer = bearerToken(request)
  if (bearer !== null) {
    return secret !== null && secretMatches(bearer, secret) ? "granted" : "unauthenticated"
  }
  const role = deps.sessionUserRole ?? null
  if (role === null) return "unauthenticated"
  return role === "admin" ? "granted" : "forbidden"
}

const gcBodySchema = z
  .object({ workspaceId: z.string().regex(ID_SEGMENT).optional() })
  .strict()

const readGcBody = async (request: Request) => {
  const text = await request.text()
  if (text.trim().length === 0) return { success: true as const, data: {} }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { success: false as const }
  }
  return gcBodySchema.safeParse(json)
}

const listAllWorkspaceIds = async () =>
  (await listWorkspacesWithOwners()).map((workspace) => workspace.id)

const json = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { ...NO_STORE, "Content-Type": "application/json" },
  })

export const handleFileGcPost = async (request: Request, deps: FileGcDeps = {}) => {
  const access = resolveGcAccess(request, deps)
  if (access === "unauthenticated") return status(401)
  if (access === "forbidden") return status(403)

  const body = await readGcBody(request)
  if (!body.success) return status(400)

  const serviceDeps = {
    registry: deps.registry ?? workspaceRegistry,
    blobStore: deps.blobStore ?? defaultBlobStore,
  }
  const workspaceIds =
    body.data.workspaceId !== undefined
      ? [body.data.workspaceId]
      : await (deps.listWorkspaceIds ?? listAllWorkspaceIds)()

  const results: FileGcOutcome[] = []
  for (const workspaceId of workspaceIds) {
    try {
      results.push(await runWorkspaceFileGc(serviceDeps, { workspaceId }))
    } catch (error) {
      logger.warn({ workspaceId, err: error }, "Workspace file GC failed")
      results.push({
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return json({ results })
}

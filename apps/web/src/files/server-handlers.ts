import { timingSafeEqual } from "node:crypto"
import { listWorkspacesWithOwners } from "@knight-os/auth/data-access"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "@knight-os/server/db/workspace-registry"
import {
  blobStore as defaultBlobStore,
  logger,
  runWorkspaceFileGc,
  type BlobStore,
  type WorkspaceFileGcResult,
} from "@knight-os/server/services"
import { z } from "zod"

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/
const NO_STORE = { "Cache-Control": "no-store" } as const

const status = (code: number) => new Response(null, { status: code, headers: NO_STORE })

const bearerToken = (request: Request) => {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")
  return match ? match[1].trim() : null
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
  const knownIds = await (deps.listWorkspaceIds ?? listAllWorkspaceIds)()
  const requestedId = body.data.workspaceId
  // Acquiring an unknown id would create its database, so a typo never gets that far.
  if (requestedId !== undefined && !knownIds.includes(requestedId)) return status(404)
  const workspaceIds = requestedId !== undefined ? [requestedId] : knownIds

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

import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { AuthUser } from "@knight-os/auth"
import { verifyMcpApiKey } from "@knight-os/auth/services"
import { getAppBaseUrl } from "@knight-os/auth/utils"
import {
  DEFAULT_WORKSPACE_GENERAL_SETTINGS,
  type WorkspaceGeneralSettings,
} from "@knight-os/core/schemas"
import { createUseCaseContext } from "@knight-os/data"
import {
  handleMcpHttpRequest,
  mcpRequestDeadline,
  readMcpRequestBody,
  type McpServerContext,
  type McpTelemetryEvent,
  type McpToolMode,
} from "@knight-os/mcp"
import { getAppDb } from "#db"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import { WorkspaceSettingsRepository } from "#data-access/workspace-settings"
import { logger } from "#services"

export type McpTelemetryRecord = McpTelemetryEvent & { scenario?: string }

// What goes to the JSONL file: argument names only, never their values.
export type McpTelemetryLine = Omit<McpTelemetryRecord, "args">

export type WorkspaceMcpDeps = {
  verifyKey?: typeof verifyMcpApiKey
  registry?: Pick<WorkspaceRegistry, "acquire">
  getWorkspaceGeneralSettings?: (
    workspaceId: string,
    user: AuthUser
  ) => Promise<WorkspaceGeneralSettings | null>
  appBaseUrl?: string
  allowedOrigins?: string
  allowedHosts?: string
  production?: boolean
  telemetryPath?: string
  onTelemetry?: (record: McpTelemetryRecord) => void | Promise<void>
  maxRequestBytes?: number
  timeoutMs?: number
  confirmationSecret?: string
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"])
const CORS_ALLOW_HEADERS =
  "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id, x-mcp-scenario"
const CORS_ALLOW_METHODS = "GET, POST, DELETE, OPTIONS"
const CORS_EXPOSE_HEADERS = "mcp-session-id, www-authenticate"
const BEARER = /^bearer\s+(.+)$/i
const SCENARIO_MAX_LENGTH = 120

const readGeneralSettings = async (workspaceId: string, user: AuthUser) =>
  (await new WorkspaceSettingsRepository(await getAppDb(), { user }).byWorkspaceId(workspaceId))
    ?.general ?? null

const originOf = (value: string) => urlOf(value)?.origin ?? null

const listOf = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)

const isLoopbackHostname = (hostname: string) => LOOPBACK_HOSTNAMES.has(hostname.toLowerCase())

const urlOf = (value: string) => {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

type Guard = {
  appBaseUrl: string
  allowedOrigins: string | undefined
  allowedHosts: string | undefined
  // Loopback origins and hosts only when the app itself is served there, or outside production.
  loopbackAllowed: boolean
}

const isOriginAllowed = (origin: string, guard: Guard) => {
  const url = urlOf(origin)
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return false
  if (guard.loopbackAllowed && isLoopbackHostname(url.hostname)) return true
  const allowed = [guard.appBaseUrl, ...listOf(guard.allowedOrigins)].map(originOf)
  return allowed.includes(url.origin)
}

// The authority the request was sent to, checked even without an Origin header, so a page on
// a rebinding DNS name can't reach the endpoint through the user's own browser.
const isHostAllowed = (request: Request, guard: Guard) => {
  const allowed = new Set(
    [urlOf(guard.appBaseUrl)?.host, ...listOf(guard.allowedHosts)].flatMap((host) =>
      host ? [host.toLowerCase()] : []
    )
  )
  const fits = (authority: string) => {
    const url = urlOf(`http://${authority}`)
    if (!url) return false
    if (guard.loopbackAllowed && isLoopbackHostname(url.hostname)) return true
    return allowed.has(url.host.toLowerCase()) || allowed.has(authority.toLowerCase())
  }
  const header = request.headers.get("host")
  const authorities = [urlOf(request.url)?.host, header].flatMap((each) => (each ? [each] : []))
  return authorities.length > 0 && authorities.every(fits)
}

const corsHeaders = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
  "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
  "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
  "Access-Control-Max-Age": "600",
  Vary: "Origin",
})

const withCors = (response: Response, origin: string | null) => {
  if (origin === null) return response
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(corsHeaders(origin))) headers.set(name, value)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

const bearerTokenOf = (request: Request) => {
  const header = request.headers.get("authorization")?.trim()
  const token = header ? BEARER.exec(header)?.[1]?.trim() : undefined
  return token || null
}

const forbiddenHost = () =>
  Response.json(
    { error: "FORBIDDEN_HOST", message: "Host not allowed." },
    { status: 403 }
  )

const forbiddenOrigin = () =>
  Response.json(
    { error: "FORBIDDEN_ORIGIN", message: "Origin not allowed." },
    { status: 403 }
  )

const unauthorized = (message: string) =>
  Response.json(
    { error: "UNAUTHORIZED", message },
    { status: 401, headers: { "WWW-Authenticate": "Bearer" } }
  )

const scenarioOf = (request: Request) => {
  const value = request.headers.get("x-mcp-scenario")?.trim()
  return value ? value.slice(0, SCENARIO_MAX_LENGTH) : undefined
}

const modeOf = (request: Request): McpToolMode | null => {
  const value = new URL(request.url).searchParams.get("mode")
  if (value === null || value === "full") return "full"
  if (value === "compact") return "compact"
  return null
}

const invalidMode = () =>
  Response.json(
    { error: "INVALID_MODE", message: 'mode must be "full" or "compact".' },
    { status: 400 }
  )

// Args stay out of the log and the telemetry file: they carry note bodies and other
// workspace content.
const withoutArgs = (record: McpTelemetryRecord): McpTelemetryLine => {
  const { args: _args, ...rest } = record
  return rest
}

const appendTelemetryLine = async (path: string, record: McpTelemetryRecord) => {
  try {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify(withoutArgs(record))}\n`)
  } catch (err) {
    logger.warn({ err, path }, "MCP telemetry line could not be written")
  }
}

const logToolCall = (record: McpTelemetryRecord) => {
  logger.info(withoutArgs(record), "MCP tool call")
}

export const handleWorkspaceMcpRequest = async (
  request: Request,
  deps: WorkspaceMcpDeps = {}
): Promise<Response> => {
  const {
    verifyKey = verifyMcpApiKey,
    registry = workspaceRegistry,
    getWorkspaceGeneralSettings = readGeneralSettings,
    allowedOrigins = process.env.MCP_ALLOWED_ORIGINS,
    allowedHosts = process.env.MCP_ALLOWED_HOSTS,
    production = process.env.NODE_ENV === "production",
    telemetryPath = process.env.MCP_TELEMETRY_LOG,
    onTelemetry,
    maxRequestBytes,
    timeoutMs,
    confirmationSecret = process.env.BETTER_AUTH_SECRET?.trim() || undefined,
  } = deps
  const deadline = mcpRequestDeadline(request, timeoutMs)
  const appBaseUrl = deps.appBaseUrl ?? getAppBaseUrl()
  const appUrl = urlOf(appBaseUrl)
  const guard: Guard = {
    appBaseUrl,
    allowedOrigins,
    allowedHosts,
    loopbackAllowed: !production || (appUrl !== null && isLoopbackHostname(appUrl.hostname)),
  }

  if (!isHostAllowed(request, guard)) return forbiddenHost()

  const origin = request.headers.get("origin")
  if (origin !== null && !isOriginAllowed(origin, guard)) {
    return forbiddenOrigin()
  }
  const respond = (response: Response) => withCors(response, origin)

  if (request.method === "OPTIONS") return respond(new Response(null, { status: 204 }))

  const mode = modeOf(request)
  if (!mode) return respond(invalidMode())

  const token = bearerTokenOf(request)
  if (!token) return respond(unauthorized("Send an API key as Authorization: Bearer <key>."))

  const verified = await verifyKey(token)
  if (!verified) return respond(unauthorized("The API key is invalid, expired or revoked."))
  const { user } = verified

  let parsedBody: unknown
  if (request.method === "POST") {
    const read = await readMcpRequestBody(request, { maxBytes: maxRequestBytes, signal: deadline })
    if (!read.ok) return respond(read.response)
    parsedBody = read.body
  }

  const general =
    (await getWorkspaceGeneralSettings(verified.workspace.id, user)) ??
    DEFAULT_WORKSPACE_GENERAL_SETTINGS
  const scenario = scenarioOf(request)

  const { database, release } = await registry.acquire(verified.workspace.id)
  try {
    const ctx: McpServerContext = {
      user: { id: user.id, name: user.name, email: user.email },
      workspace: verified.workspace,
      role: verified.role,
      scope: verified.scope,
      keyId: verified.keyId,
      mode,
      appBaseUrl,
      timezone: general.timezone,
      confirmationSecret,
      getDailyNoteFormat: async () => ({
        dateOrder: general.dateOrder,
        dateSeparator: general.dateSeparator,
      }),
      useCaseContext: createUseCaseContext({
        workspaceId: verified.workspace.id,
        db: database.db,
        withTransaction: database.withTransaction,
      }),
      onTelemetry: async (event) => {
        const record: McpTelemetryRecord = scenario ? { ...event, scenario } : event
        logToolCall(record)
        if (telemetryPath) await appendTelemetryLine(telemetryPath, record)
        await onTelemetry?.(record)
      },
    }
    return respond(await handleMcpHttpRequest(request, ctx, { parsedBody, signal: deadline }))
  } finally {
    release()
  }
}

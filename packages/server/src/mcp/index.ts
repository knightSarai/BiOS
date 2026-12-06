import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { AuthUser } from "@knight-os/auth"
import { findUserById } from "@knight-os/auth/data-access"
import { verifyMcpApiKey } from "@knight-os/auth/services"
import { getAppBaseUrl } from "@knight-os/auth/utils"
import {
  DEFAULT_WORKSPACE_GENERAL_SETTINGS,
  type WorkspaceGeneralSettings,
} from "@knight-os/core/schemas"
import { createUseCaseContext } from "@knight-os/data"
import {
  handleMcpHttpRequest,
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
import { releaseAfterResponse } from "#trpc/data-context"

export type McpTelemetryRecord = McpTelemetryEvent & { scenario?: string }

export type WorkspaceMcpDeps = {
  verifyKey?: typeof verifyMcpApiKey
  findUser?: (id: string) => Promise<AuthUser | null>
  registry?: Pick<WorkspaceRegistry, "acquire">
  getWorkspaceGeneralSettings?: (
    workspaceId: string,
    user: AuthUser
  ) => Promise<WorkspaceGeneralSettings | null>
  appBaseUrl?: string
  allowedOrigins?: string
  telemetryPath?: string
  onTelemetry?: (record: McpTelemetryRecord) => void | Promise<void>
}

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i
const BEARER = /^bearer\s+(.+)$/i
const SCENARIO_MAX_LENGTH = 120

const readGeneralSettings = async (workspaceId: string, user: AuthUser) =>
  (await new WorkspaceSettingsRepository(await getAppDb(), { user }).byWorkspaceId(workspaceId))
    ?.general ?? null

const originOf = (value: string) => {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

const isOriginAllowed = (
  origin: string,
  appBaseUrl: string,
  allowedOrigins: string | undefined
) => {
  if (LOOPBACK_ORIGIN.test(origin)) return true
  const normalized = originOf(origin)
  if (!normalized) return false
  const allowed = [
    appBaseUrl,
    ...(allowedOrigins ?? "").split(",").map((entry) => entry.trim()),
  ]
    .filter(Boolean)
    .map(originOf)
  return allowed.includes(normalized)
}

const bearerTokenOf = (request: Request) => {
  const header = request.headers.get("authorization")?.trim()
  const token = header ? BEARER.exec(header)?.[1]?.trim() : undefined
  return token || null
}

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

const appendTelemetryLine = async (path: string, record: McpTelemetryRecord) => {
  try {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify(record)}\n`)
  } catch (err) {
    logger.warn({ err, path }, "MCP telemetry line could not be written")
  }
}

// Args stay out of the server log: they carry note bodies and other workspace content.
const logToolCall = (record: McpTelemetryRecord) => {
  const { args, ...rest } = record
  logger.info({ ...rest, argKeys: Object.keys(args) }, "MCP tool call")
}

export const handleWorkspaceMcpRequest = async (
  request: Request,
  deps: WorkspaceMcpDeps = {}
): Promise<Response> => {
  const {
    verifyKey = verifyMcpApiKey,
    findUser = findUserById,
    registry = workspaceRegistry,
    getWorkspaceGeneralSettings = readGeneralSettings,
    allowedOrigins = process.env.MCP_ALLOWED_ORIGINS,
    telemetryPath = process.env.MCP_TELEMETRY_LOG,
    onTelemetry,
  } = deps
  const appBaseUrl = deps.appBaseUrl ?? getAppBaseUrl()

  const origin = request.headers.get("origin")
  if (origin !== null && !isOriginAllowed(origin, appBaseUrl, allowedOrigins)) {
    return forbiddenOrigin()
  }

  const mode = modeOf(request)
  if (!mode) return invalidMode()

  const token = bearerTokenOf(request)
  if (!token) return unauthorized("Send an API key as Authorization: Bearer <key>.")

  const verified = await verifyKey(token)
  if (!verified) return unauthorized("The API key is invalid, expired or revoked.")

  const user = await findUser(verified.userId)
  if (!user) return unauthorized("The API key is invalid, expired or revoked.")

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
    const response = await handleMcpHttpRequest(request, ctx)
    return releaseAfterResponse(response, release)
  } catch (error) {
    release()
    throw error
  }
}

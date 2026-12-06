import { createHash } from "node:crypto"
import { z } from "zod"
import {
  fromUnixSeconds,
  utcPlusSeconds,
  type UtcDatetime,
} from "@knight-os/core/datetime"

const TURSO_API_URL = "https://api.turso.tech/v1/"

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const PLAIN_DB_ID_PATTERN = /^[a-z0-9-]+$/
const DB_PREFIX_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const DB_NAME_PREFIX = "ws-"
const MAX_DB_NAME_LENGTH = 64
const MAX_DB_PREFIX_LENGTH = 32
const HASH_LENGTH = 8
const DEFAULT_TIMEOUT_MS = 10_000

// The production build inlines NODE_ENV, so a built server stays in production even when
// the deploy lost NODE_ENV together with its Turso env.
const BUILT_FOR_PRODUCTION = process.env.NODE_ENV === "production"

// Lets dev and prod share one Turso org and group while keeping their databases apart.
export const normalizeTursoDbPrefix = (prefix?: string): string => {
  if (prefix === undefined || prefix === "") return ""
  if (!DB_PREFIX_PATTERN.test(prefix)) {
    throw new Error(`Invalid Turso database prefix: ${prefix}`)
  }
  const normalized = prefix.endsWith("-") ? prefix : `${prefix}-`
  if (normalized.length > MAX_DB_PREFIX_LENGTH) {
    throw new Error(
      `Turso database prefix is longer than ${MAX_DB_PREFIX_LENGTH} characters: ${prefix}`
    )
  }
  return normalized
}

// Workspace databases are always `<prefix>ws-…`, so the control-plane name never collides.
export const tursoAppDbNameFor = (dbPrefix?: string): string =>
  `${normalizeTursoDbPrefix(dbPrefix)}app`

export type TursoEnvConfig = {
  organization: string
  apiToken: string
  group: string
  useTursoDb: boolean
  dbPrefix: string
}

export type TursoEnvSettings = Pick<
  TursoEnvConfig,
  "group" | "useTursoDb" | "dbPrefix"
>

// Explicit settings win; anything left unset falls back to TURSO_GROUP, TURSO_USE_TURSODB
// and TURSO_DB_PREFIX.
export const resolveTursoEnvSettings = (
  overrides: Partial<TursoEnvSettings> = {},
  env: NodeJS.ProcessEnv = process.env
): TursoEnvSettings => ({
  group: overrides.group ?? (env.TURSO_GROUP || "default"),
  useTursoDb: overrides.useTursoDb ?? env.TURSO_USE_TURSODB === "true",
  dbPrefix: normalizeTursoDbPrefix(overrides.dbPrefix ?? env.TURSO_DB_PREFIX),
})

export const resolveTursoEnvConfig = (
  env: NodeJS.ProcessEnv = process.env
): TursoEnvConfig | null => {
  const organization = env.TURSO_ORGANIZATION
  const apiToken = env.TURSO_API_TOKEN
  if (Boolean(organization) !== Boolean(apiToken)) {
    throw new Error(
      "Incomplete Turso configuration: both TURSO_ORGANIZATION and TURSO_API_TOKEN must be set"
    )
  }
  if (!organization || !apiToken) {
    // A deploy that lost its Turso env must fail instead of serving from empty local files.
    if (BUILT_FOR_PRODUCTION || env.NODE_ENV === "production") {
      throw new Error(
        "Turso is not configured: production needs TURSO_ORGANIZATION and TURSO_API_TOKEN and never falls back to local SQLite files"
      )
    }
    return null
  }
  return { organization, apiToken, ...resolveTursoEnvSettings({}, env) }
}

// Turso names are lowercase alphanumerics and hyphens (max 64), while Better Auth ids are
// mixed case. Ids that already fit keep a readable name; the rest get a hash suffix so two
// ids differing only in case or punctuation never share a database.
export const tursoDbNameFor = (
  workspaceId: string,
  dbPrefix?: string
): string => {
  const fullPrefix = `${normalizeTursoDbPrefix(dbPrefix)}${DB_NAME_PREFIX}`
  const maxPlainIdLength = MAX_DB_NAME_LENGTH - fullPrefix.length - 1
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new Error(`Invalid workspace id for a database name: ${workspaceId}`)
  }
  if (
    PLAIN_DB_ID_PATTERN.test(workspaceId) &&
    workspaceId.length <= maxPlainIdLength &&
    !workspaceId.endsWith("-")
  ) {
    return `${fullPrefix}${workspaceId}`
  }

  const hash = createHash("sha256")
    .update(workspaceId)
    .digest("hex")
    .slice(0, HASH_LENGTH)
  const room = MAX_DB_NAME_LENGTH - fullPrefix.length - HASH_LENGTH - 1
  const normalized = workspaceId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, room)
    .replace(/-$/, "")

  return normalized
    ? `${fullPrefix}${normalized}-${hash}`
    : `${fullPrefix}${hash}`
}

export class TursoPlatformError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = "TursoPlatformError"
  }
}

export type TursoDatabase = {
  id: string
  name: string
  hostname: string
  group: string
}

export type TursoToken = { jwt: string; expiresAt: UtcDatetime }

export type TokenExpiration = `${number}${"s" | "m" | "h" | "d" | "w"}`
export type TokenAuthorization = "full-access" | "read-only"
export type TokenOptions = {
  expiration: TokenExpiration
  authorization: TokenAuthorization
}

export type DatabaseOptions = { group: string; useTursoDb?: boolean }

export type TursoPlatformConfig = {
  organization: string
  apiToken: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const databaseResponseSchema = z.object({
  database: z.object({
    DbId: z.string().min(1),
    Name: z.string().min(1),
    Hostname: z.string().min(1),
    group: z.string().optional(),
  }),
})

const tokenResponseSchema = z.object({ jwt: z.string().min(1) })

const errorBodySchema = z.object({ error: z.string() })

const jwtClaimsSchema = z.object({ exp: z.number().optional() })

const EXPIRATION_UNIT_SECONDS = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
} as const

export const expirationSeconds = (expiration: TokenExpiration) => {
  const unit = expiration.slice(-1) as keyof typeof EXPIRATION_UNIT_SECONDS
  return Number(expiration.slice(0, -1)) * EXPIRATION_UNIT_SECONDS[unit]
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const jwtExpiry = (jwt: string): UtcDatetime | null => {
  const payload = jwt.split(".")[1]
  if (!payload) return null
  const claims = jwtClaimsSchema.safeParse(
    parseJson(Buffer.from(payload, "base64url").toString("utf8"))
  )
  return claims.success && claims.data.exp !== undefined
    ? fromUnixSeconds(claims.data.exp)
    : null
}

export const createTursoPlatformClient = ({
  organization,
  apiToken,
  baseUrl = TURSO_API_URL,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: TursoPlatformConfig) => {
  const org = encodeURIComponent(organization)

  const request = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    { body, query }: { body?: unknown; query?: Record<string, string> } = {}
  ) => {
    const url = new URL(path, baseUrl)
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value)
    }
    return fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  }

  const fail = async (response: Response, action: string): Promise<never> => {
    const text = await response.text().catch(() => "")
    const parsed = errorBodySchema.safeParse(parseJson(text))
    const detail = parsed.success ? parsed.data.error : text
    throw new TursoPlatformError(
      `Turso Platform API failed to ${action} (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
      response.status
    )
  }

  const toDatabase = (body: unknown, fallbackGroup: string): TursoDatabase => {
    const { database } = databaseResponseSchema.parse(body)
    return {
      id: database.DbId,
      name: database.Name,
      hostname: database.Hostname,
      group: database.group ?? fallbackGroup,
    }
  }

  const toToken = (body: unknown, expiration: TokenExpiration): TursoToken => {
    const { jwt } = tokenResponseSchema.parse(body)
    return {
      jwt,
      expiresAt: jwtExpiry(jwt) ?? utcPlusSeconds(expirationSeconds(expiration)),
    }
  }

  const databasePath = (name: string) =>
    `organizations/${org}/databases/${encodeURIComponent(name)}`

  const getDatabase = async (name: string): Promise<TursoDatabase | null> => {
    const response = await request("GET", databasePath(name))
    if (response.status === 404) return null
    if (!response.ok) return fail(response, `read database ${name}`)
    return toDatabase(await response.json(), "")
  }

  const createDatabase = async (
    name: string,
    { group, useTursoDb = false }: DatabaseOptions
  ): Promise<TursoDatabase> => {
    const response = await request("POST", `organizations/${org}/databases`, {
      body: { name, group, ...(useTursoDb ? { use_tursodb: true } : {}) },
    })
    if (response.status === 409) {
      const existing = await getDatabase(name)
      if (existing) return existing
      return fail(response, `create database ${name}`)
    }
    if (!response.ok) return fail(response, `create database ${name}`)
    return toDatabase(await response.json(), group)
  }

  const ensureDatabase = async (
    name: string,
    options: DatabaseOptions
  ): Promise<TursoDatabase> =>
    (await getDatabase(name)) ?? createDatabase(name, options)

  const deleteDatabase = async (name: string): Promise<void> => {
    const response = await request("DELETE", databasePath(name))
    if (response.status === 404) return
    if (!response.ok) return fail(response, `delete database ${name}`)
  }

  // No request body: the AWS groups reject any `permissions.read_attach` payload with HTTP 400.
  const createToken = async (
    path: string,
    { expiration, authorization }: TokenOptions,
    action: string
  ): Promise<TursoToken> => {
    const response = await request("POST", path, {
      query: { expiration, authorization },
    })
    if (!response.ok) return fail(response, action)
    return toToken(await response.json(), expiration)
  }

  const createGroupToken = (group: string, options: TokenOptions) =>
    createToken(
      `organizations/${org}/groups/${encodeURIComponent(group)}/auth/tokens`,
      options,
      `create a token for group ${group}`
    )

  const createDatabaseToken = (name: string, options: TokenOptions) =>
    createToken(
      `${databasePath(name)}/auth/tokens`,
      options,
      `create a token for database ${name}`
    )

  return {
    getDatabase,
    createDatabase,
    ensureDatabase,
    deleteDatabase,
    createGroupToken,
    createDatabaseToken,
  }
}

export type TursoPlatformClient = ReturnType<typeof createTursoPlatformClient>

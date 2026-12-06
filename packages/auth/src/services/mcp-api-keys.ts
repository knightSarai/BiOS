import { z } from "zod"
import { now } from "@knight-os/core/datetime"
import { ForbiddenError } from "@knight-os/core/errors"
import { auth, type AuthUser } from "#auth"
import {
  deleteUserApiKeyForWorkspace,
  listUserApiKeysForWorkspace,
} from "#data-access/api-keys"
import { findUserById } from "#data-access/users"
import { getWorkspaceMembershipById } from "#data-access/workspaces"
import { db, type DB } from "#db"

export const mcpKeyPermissionSchema = z.enum(["read", "write"])

export const mcpKeyScopeSchema = z.object({
  workspaceId: z.string().min(1),
  permission: mcpKeyPermissionSchema,
  areaIds: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]),
  includeGoals: z.boolean().default(false),
  includeDailyNotes: z.boolean().default(false),
  includeNotebook: z.boolean().default(false),
  manageSchema: z.boolean().optional(),
})

export type McpKeyPermission = z.infer<typeof mcpKeyPermissionSchema>
export type McpKeyScope = z.infer<typeof mcpKeyScopeSchema>
export type McpKeyScopeInput = z.input<typeof mcpKeyScopeSchema>
export type NormalizedMcpKeyScope = Required<McpKeyScope>

export const normalizeMcpKeyScope = (
  scope: McpKeyScope
): NormalizedMcpKeyScope =>
  scope.areaIds === "all"
    ? {
        ...scope,
        includeGoals: true,
        includeDailyNotes: true,
        includeNotebook: true,
        manageSchema: true,
      }
    : { ...scope, manageSchema: scope.manageSchema ?? false }

export type VerifiedMcpApiKey = {
  keyId: string
  name: string | null
  userId: string
  user: AuthUser
  workspace: { id: string; name: string; slug: string }
  role: string
  scope: NormalizedMcpKeyScope
}

export type McpApiKeyDeps = {
  authInstance?: typeof auth
  database?: DB
}

export class McpKeyWorkspaceAccessError extends ForbiddenError {
  constructor() {
    super("You are not a member of this workspace")
  }
}

const parseScope = (metadata: unknown) => {
  const parsed = mcpKeyScopeSchema.safeParse(metadata)
  return parsed.success ? normalizeMcpKeyScope(parsed.data) : null
}

const parseStoredScope = (metadata: string | null) => {
  if (metadata === null) return null
  try {
    return parseScope(JSON.parse(metadata))
  } catch {
    return null
  }
}

const isBanned = (user: { banned: boolean | null; banExpires: Date | null }) =>
  user.banned === true && (user.banExpires === null || user.banExpires > now())

export const createMcpApiKey = async (
  input: {
    userId: string
    name: string
    scope: McpKeyScopeInput
    expiresIn?: number
  },
  { authInstance = auth, database = db }: McpApiKeyDeps = {}
) => {
  const scope = normalizeMcpKeyScope(mcpKeyScopeSchema.parse(input.scope))
  const membership = await getWorkspaceMembershipById(
    input.userId,
    scope.workspaceId,
    database
  )
  if (!membership) throw new McpKeyWorkspaceAccessError()

  const created = await authInstance.api.createApiKey({
    body: {
      userId: input.userId,
      name: input.name,
      metadata: scope,
      expiresIn: input.expiresIn ?? null,
    },
  })

  return {
    id: created.id,
    name: created.name,
    key: created.key,
    prefix: created.prefix,
    start: created.start,
    scope,
    expiresAt: created.expiresAt,
    createdAt: created.createdAt,
  }
}

export const verifyMcpApiKey = async (
  rawKey: string,
  { authInstance = auth, database = db }: McpApiKeyDeps = {}
): Promise<VerifiedMcpApiKey | null> => {
  const result = await authInstance.api.verifyApiKey({ body: { key: rawKey } })
  if (!result.valid || !result.key) return null

  const scope = parseScope(result.key.metadata)
  if (!scope) return null

  const userId = result.key.referenceId
  const [membership, user] = await Promise.all([
    getWorkspaceMembershipById(userId, scope.workspaceId, database),
    findUserById(userId, database),
  ])
  if (!membership || !user || isBanned(user)) return null

  return {
    keyId: result.key.id,
    name: result.key.name,
    userId,
    user,
    workspace: {
      id: membership.workspace.id,
      name: membership.workspace.name,
      slug: membership.workspace.slug,
    },
    role: membership.role,
    scope,
  }
}

export const listMcpApiKeys = async (
  input: { userId: string; workspaceId: string },
  { database = db }: McpApiKeyDeps = {}
) => {
  const rows = await listUserApiKeysForWorkspace(
    input.userId,
    input.workspaceId,
    database
  )
  return rows.flatMap(({ metadata, ...row }) => {
    const scope = parseStoredScope(metadata)
    return scope ? [{ ...row, scope }] : []
  })
}

export const revokeMcpApiKey = async (
  input: { userId: string; workspaceId: string; keyId: string },
  { database = db }: McpApiKeyDeps = {}
) => await deleteUserApiKeyForWorkspace(input, database)

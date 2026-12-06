import { and, desc, eq, sql } from "drizzle-orm"
import { db, type DB } from "#db"
import { apikeys } from "#db/schema"

const metadataWorkspaceId = sql`json_extract(${apikeys.metadata}, '$.workspaceId')`

export const listUserApiKeysForWorkspace = async (
  userId: string,
  workspaceId: string,
  database: DB = db
) =>
  await database
    .select({
      id: apikeys.id,
      name: apikeys.name,
      start: apikeys.start,
      prefix: apikeys.prefix,
      enabled: apikeys.enabled,
      metadata: apikeys.metadata,
      lastRequest: apikeys.lastRequest,
      expiresAt: apikeys.expiresAt,
      createdAt: apikeys.createdAt,
    })
    .from(apikeys)
    .where(
      and(
        eq(apikeys.referenceId, userId),
        eq(metadataWorkspaceId, workspaceId)
      )
    )
    .orderBy(desc(apikeys.createdAt))

export const deleteUserApiKeyForWorkspace = async (
  input: { userId: string; workspaceId: string; keyId: string },
  database: DB = db
) => {
  const deleted = await database
    .delete(apikeys)
    .where(
      and(
        eq(apikeys.id, input.keyId),
        eq(apikeys.referenceId, input.userId),
        eq(metadataWorkspaceId, input.workspaceId)
      )
    )
    .returning({ id: apikeys.id })
  return deleted.length > 0
}

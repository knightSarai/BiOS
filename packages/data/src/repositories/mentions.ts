import { and, asc, eq, exists, or, sql } from "drizzle-orm"
import type { DataDb } from "../db/types"
import { activities } from "../schema/activities"
import {
  documents,
  mentionId,
  mentions,
  type MentionRow,
  type MentionSourceKey,
  type MentionTargetKey,
  type NewMentionRow,
} from "../schema/notebook"
import { isLiveActivity } from "./activities"
import { isLiveDocument } from "./documents"

export type MentionTarget = {
  targetKey: MentionTargetKey
  blockId: string | null
}

const DOCUMENT_PREFIX = "document:"
const ACTIVITY_PREFIX = "activity:"

const sameRows = (
  stored: readonly Pick<MentionRow, "targetKey" | "blockId">[],
  next: readonly MentionTarget[]
) => {
  if (stored.length !== next.length) return false
  const byTarget = new Map(stored.map((row) => [row.targetKey, row.blockId]))
  return next.every(
    (target) => byTarget.has(target.targetKey) && byTarget.get(target.targetKey) === target.blockId
  )
}

export const createMentionsRepo = (db: DataDb, workspaceId: string) => {
  const inWorkspace = eq(mentions.workspaceId, workspaceId)
  const ofSource = (sourceKey: MentionSourceKey) =>
    and(inWorkspace, eq(mentions.sourceKey, sourceKey))

  const idAfter = (prefix: string) =>
    sql`substr(${mentions.sourceKey}, ${prefix.length + 1})`
  const hasPrefix = (prefix: string) =>
    sql`substr(${mentions.sourceKey}, 1, ${prefix.length}) = ${prefix}`

  // A deleted source drops out of backlinks; its rows stay so Undo brings them back.
  const sourceIsLive = or(
    and(
      hasPrefix(DOCUMENT_PREFIX),
      exists(
        db
          .select({ one: sql`1` })
          .from(documents)
          .where(
            and(
              eq(documents.id, idAfter(DOCUMENT_PREFIX)),
              eq(documents.workspaceId, workspaceId),
              isLiveDocument(workspaceId)
            )
          )
      )
    ),
    and(
      hasPrefix(ACTIVITY_PREFIX),
      exists(
        db
          .select({ one: sql`1` })
          .from(activities)
          .where(
            and(
              eq(activities.id, idAfter(ACTIVITY_PREFIX)),
              eq(activities.workspaceId, workspaceId),
              isLiveActivity(workspaceId)
            )
          )
      )
    )
  )

  const listForSource = (sourceKey: MentionSourceKey): Promise<MentionRow[]> =>
    db.select().from(mentions).where(ofSource(sourceKey)).orderBy(asc(mentions.id))

  return {
    listForSource,

    // The editor sends every mention in the source on each save, so the old set is replaced,
    // not merged. Says whether anything changed.
    replaceForSource: async (sourceKey: MentionSourceKey, targets: readonly MentionTarget[]) => {
      const unique = [
        ...new Map(
          targets
            .filter((target) => target.targetKey !== sourceKey)
            .map((target) => [target.targetKey, target])
        ).values(),
      ]
      if (sameRows(await listForSource(sourceKey), unique)) return false
      await db.delete(mentions).where(ofSource(sourceKey))
      if (unique.length > 0) {
        await db.insert(mentions).values(
          unique.map((target) => ({
            id: mentionId(sourceKey, target.targetKey),
            workspaceId,
            sourceKey,
            targetKey: target.targetKey,
            blockId: target.blockId,
          }))
        )
      }
      return true
    },

    backlinksTo: (targetKey: MentionTargetKey): Promise<MentionRow[]> =>
      db
        .select()
        .from(mentions)
        .where(and(inWorkspace, eq(mentions.targetKey, targetKey), sourceIsLive))
        .orderBy(asc(mentions.id)),

    insertMany: async (rows: readonly Omit<NewMentionRow, "workspaceId">[]) => {
      if (rows.length === 0) return 0
      const inserted = await db
        .insert(mentions)
        .values(rows.map((row) => ({ ...row, workspaceId })))
        .onConflictDoNothing()
        .returning({ id: mentions.id })
      return inserted.length
    },
  }
}

export type MentionsRepo = ReturnType<typeof createMentionsRepo>

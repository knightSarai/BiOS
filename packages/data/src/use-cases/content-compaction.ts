import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { computeContentHead, mergeUpdatesV2 } from "../content"
import type { Repos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import { contentHeadOf } from "./content"
import type { UseCaseContext } from "./context"

export const COMPACTION_MIN_ROWS = 500
export const COMPACTION_MIN_BYTES = 1024 * 1024
export const COMPACTION_IDLE_MS = 60_000

export type CompactionOptions = {
  minRowCount?: number
  minTotalBytes?: number
  idleMs?: number
}

const thresholdsOf = (options: CompactionOptions = {}) => ({
  minRowCount: options.minRowCount ?? COMPACTION_MIN_ROWS,
  minTotalBytes: options.minTotalBytes ?? COMPACTION_MIN_BYTES,
  idleMs: options.idleMs ?? COMPACTION_IDLE_MS,
})

const idleCutoff = (idleMs: number) => addSeconds(parseUtc(now()), -idleMs / 1000)

// byId only answers for live rows, so an owner deleted itself or under a deleted folder or
// parent keeps every row for Undo.
const isLiveOwner = async (repos: Repos, owner: ContentOwner) =>
  (owner.kind === "document"
    ? await repos.documents.byId(owner.id)
    : await repos.activities.byId(owner.id)) !== null

const advanceDerivedFrom = (repos: Repos, owner: ContentOwner, fromHead: string, toHead: string) =>
  owner.kind === "document"
    ? repos.documents.advanceDerivedFrom(owner.id, fromHead, toHead)
    : repos.activities.advanceDerivedFrom(owner.id, fromHead, toHead)

export const compactOwnerContent = (
  ctx: UseCaseContext,
  owner: ContentOwner,
  options?: CompactionOptions
) => {
  const { minRowCount, minTotalBytes, idleMs } = thresholdsOf(options)

  return ctx.withTransaction(async (repos) => {
    if (!(await isLiveOwner(repos, owner))) {
      return { compacted: false as const, owner, reason: "missing-or-deleted" as const }
    }

    const rows = await repos.contentUpdates.list(owner)
    const [first] = rows
    if (first === undefined || rows.length < 2) {
      return { compacted: false as const, owner, reason: "below-threshold" as const }
    }
    const totalBytes = rows.reduce((sum, row) => sum + row.update.byteLength, 0)
    if (rows.length <= minRowCount && totalBytes <= minTotalBytes) {
      return { compacted: false as const, owner, reason: "below-threshold" as const }
    }
    const latest = rows.reduce(
      (max, row) => (row.createdAt > max ? row.createdAt : max),
      first.createdAt
    )
    if (idleMs > 0 && latest > idleCutoff(idleMs)) {
      return { compacted: false as const, owner, reason: "not-idle" as const }
    }

    const oldIds = rows.map((row) => row.id)
    const oldHead = computeContentHead(oldIds)
    const newId = uuidV7()
    await repos.contentUpdates.append({
      id: newId,
      ownerKind: owner.kind,
      ownerId: owner.id,
      update: mergeUpdatesV2(rows.map((row) => row.update)),
      createdAt: parseUtc(now()),
    })
    await repos.contentUpdates.deleteByIds(owner, oldIds)
    const newHead = await contentHeadOf(repos, owner)
    const derivedFromAdvanced = await advanceDerivedFrom(repos, owner, oldHead, newHead)

    return {
      compacted: true as const,
      owner,
      removedCount: oldIds.length,
      newId,
      oldHead,
      newHead,
      derivedFromAdvanced,
    }
  })
}

export type OwnerCompactionResult = Awaited<ReturnType<typeof compactOwnerContent>>

// Each owner gets its own short transaction, so a sweep never holds the database for long.
export const compactWorkspaceContent = async (
  ctx: UseCaseContext,
  options?: CompactionOptions
) => {
  const { minRowCount, minTotalBytes, idleMs } = thresholdsOf(options)
  const candidates = await ctx.repos.contentUpdates.listCompactableOwners({
    minRowCount,
    minTotalBytes,
    olderThan: idleCutoff(idleMs),
  })

  const results: OwnerCompactionResult[] = []
  for (const candidate of candidates) {
    results.push(await compactOwnerContent(ctx, candidate.owner, options))
  }

  return {
    checked: candidates.length,
    compacted: results.filter((result) => result.compacted).length,
    results,
  }
}

export type WorkspaceCompactionResult = Awaited<ReturnType<typeof compactWorkspaceContent>>

import { now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { ConflictError, NotFoundError } from "@knight-os/core/errors"
import { titledContentUpdate, type EditorContent } from "@knight-os/editor-core"
import {
  base64ToBytes,
  buildReplaceTitleUpdate,
  bytesToBase64,
  computeContentHead,
  decodeValidStateVector,
  decodeValidUpdateV2,
  deriveContentFromUpdates,
  diffUpdatesV2,
  isNewerSchemaContent,
  mergeUpdatesV2,
  rejectUnsafeLinks,
} from "../content"
import { fileRefId, type FileRefSourceKey } from "../domain/files"
import type { Repos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import { mentionId, type MentionSourceKey, type MentionTargetKey } from "../schema/notebook"
import type { UseCaseContext } from "./context"
import { syncEntityFolderInTx } from "./entity-folders"

const updatesOf = async (repos: Repos, owner: ContentOwner) =>
  (await repos.contentUpdates.list(owner)).map((row) => row.update)

export const contentHeadOf = async (repos: Repos, owner: ContentOwner) =>
  computeContentHead(await repos.contentUpdates.listIds(owner))

const headOf = contentHeadOf

// An empty title is a body mid-edit, so the stored title stays until a new one is typed.
const titleChange = (stored: string, derived: EditorContent) =>
  derived.title !== "" && derived.title !== stored ? { title: derived.title } : {}

// A file block that comes back (typing it again, Undo) makes its file live again before GC purges it.
// A purging file's row is about to go, so a ref to it would dangle; pending and not-yet-prepared
// ids stay, since their upload may still finish. The body itself keeps the block either way.
export const replaceFileRefs = async (
  repos: Repos,
  sourceKey: FileRefSourceKey,
  derived: EditorContent
) => {
  const purging = await repos.files.purgingIdsAmong(derived.fileRefs.map((ref) => ref.fileId))
  const fileRefs = derived.fileRefs.filter((ref) => !purging.has(ref.fileId))
  const changed = await repos.fileRefs.replaceForSource(sourceKey, fileRefs)
  if (fileRefs.length > 0) {
    await repos.files.clearOrphanedAt(fileRefs.map((ref) => ref.fileId))
  }
  return changed
}

const writeBackActivity = async (
  repos: Repos,
  id: string,
  head: string,
  derived: EditorContent,
  updatedAt?: UtcDatetime
) => {
  const activity = await repos.activities.byId(id)
  if (!activity) return false
  const change = titleChange(activity.title, derived)
  const mentionsChanged = await repos.mentions.replaceForSource(`activity:${id}`, derived.mentions)
  const fileRefsChanged = await replaceFileRefs(repos, `activity:${id}`, derived)
  if (change.title !== undefined || activity.derivedFrom !== head || updatedAt !== undefined) {
    await repos.activities.updateDerived(id, { ...change, derivedFrom: head, updatedAt })
  }
  if (change.title !== undefined) await syncEntityFolderInTx(repos, { kind: "activity", id })
  return change.title !== undefined || mentionsChanged || fileRefsChanged
}

// A document may be untitled, so an empty title in the body is stored as it is.
const writeBackDocument = async (
  repos: Repos,
  id: string,
  head: string,
  derived: EditorContent,
  updatedAt?: UtcDatetime
) => {
  const document = await repos.documents.byId(id)
  if (!document) return false
  const titleChanged = derived.title !== document.title
  const excerptChanged = derived.excerpt !== document.excerpt
  const mentionsChanged = await repos.mentions.replaceForSource(`document:${id}`, derived.mentions)
  const fileRefsChanged = await replaceFileRefs(repos, `document:${id}`, derived)
  if (titleChanged || excerptChanged || document.derivedFrom !== head || updatedAt !== undefined) {
    await repos.documents.updateDerived(id, {
      title: derived.title,
      excerpt: derived.excerpt,
      derivedFrom: head,
      updatedAt,
    })
  }
  return titleChanged || excerptChanged || mentionsChanged || fileRefsChanged
}

const writeBackDerived = (
  repos: Repos,
  owner: ContentOwner,
  head: string,
  derived: EditorContent,
  updatedAt?: UtcDatetime
) =>
  owner.kind === "activity"
    ? writeBackActivity(repos, owner.id, head, derived, updatedAt)
    : writeBackDocument(repos, owner.id, head, derived, updatedAt)

const storedDerivedFrom = async (repos: Repos, owner: ContentOwner) => {
  const row =
    owner.kind === "activity"
      ? await repos.activities.byId(owner.id)
      : await repos.documents.byId(owner.id)
  return row ? { derivedFrom: row.derivedFrom } : null
}

// A soft-deleted owner still takes appends, so edits that land after a delete survive its undo.
const ownerExists = (repos: Repos, owner: ContentOwner) =>
  owner.kind === "activity"
    ? repos.activities.existsIncludingDeleted(owner.id)
    : repos.documents.existsIncludingDeleted(owner.id)

// Catches up an owner whose stored fields trail its content (an append that landed through
// sync, not through appendContent), without counting it as an edit.
const repairDerived = async (ctx: UseCaseContext, owner: ContentOwner, head: string) => {
  const stored = await storedDerivedFrom(ctx.repos, owner)
  if (!stored || stored.derivedFrom === head) return
  await ctx.withTransaction(async (repos) => {
    const current = await headOf(repos, owner)
    const { derived } = deriveContentFromUpdates(await updatesOf(repos, owner))
    if (derived !== null) await writeBackDerived(repos, owner, current, derived)
  })
}

export const loadContent = async (
  ctx: UseCaseContext,
  input: { owner: ContentOwner; head?: string }
) => {
  const head = await headOf(ctx.repos, input.owner)
  if (input.head !== undefined && input.head === head) {
    return { unchanged: true as const, head }
  }
  await repairDerived(ctx, input.owner, head)
  const merged = mergeUpdatesV2(await updatesOf(ctx.repos, input.owner))
  return { unchanged: false as const, head, update: bytesToBase64(merged) }
}

export const diffContent = async (
  ctx: UseCaseContext,
  input: { owner: ContentOwner; stateVector: string; head?: string }
) => {
  const stateVector = base64ToBytes(input.stateVector)
  decodeValidStateVector(stateVector)
  const head = await headOf(ctx.repos, input.owner)
  if (input.head !== undefined && input.head === head) {
    return { unchanged: true as const, head }
  }
  await repairDerived(ctx, input.owner, head)
  const diff = diffUpdatesV2(await updatesOf(ctx.repos, input.owner), stateVector)
  return { unchanged: false as const, head, update: bytesToBase64(diff) }
}

export const appendContent = (
  ctx: UseCaseContext,
  input: { id: string; owner: ContentOwner; update: string }
) => {
  const update = base64ToBytes(input.update)
  rejectUnsafeLinks(decodeValidUpdateV2(update))

  return ctx.withTransaction(async (repos) => {
    if (!(await ownerExists(repos, input.owner))) {
      throw new NotFoundError("That content no longer exists.")
    }
    const previousHead = await headOf(repos, input.owner)
    const inserted = await repos.contentUpdates.append({
      id: input.id,
      ownerKind: input.owner.kind,
      ownerId: input.owner.id,
      update,
      createdAt: parseUtc(now()),
    })
    const head = await headOf(repos, input.owner)
    const { derived } = deriveContentFromUpdates(await updatesOf(repos, input.owner))
    const derivedChanged =
      derived !== null && inserted
        ? await writeBackDerived(repos, input.owner, head, derived, parseUtc(now()))
        : false
    return { head, previousHead, inserted, derived, derivedChanged }
  })
}

export const appendOwnerContent = (repos: Repos, owner: ContentOwner, update: Uint8Array) =>
  repos.contentUpdates.append({
    id: uuidV7(),
    ownerKind: owner.kind,
    ownerId: owner.id,
    update,
    createdAt: parseUtc(now()),
  })

export const seedOwnerContent = (
  repos: Repos,
  owner: ContentOwner,
  title: string,
  notes?: string
) => appendOwnerContent(repos, owner, titledContentUpdate(title, notes))

// Rewriting the title paragraph of a newer body would drop the parts this version doesn't know.
export const renameOwnerContent = async (repos: Repos, owner: ContentOwner, title: string) => {
  const updates = await updatesOf(repos, owner)
  if (isNewerSchemaContent(updates)) {
    throw new ConflictError(
      "This item was edited in a newer version of the app and can't be renamed here."
    )
  }
  const delta = buildReplaceTitleUpdate(updates, title)
  if (delta.length === 0) return false
  return appendOwnerContent(repos, owner, delta)
}

export const copyOwnerContent = async (
  repos: Repos,
  fromOwner: ContentOwner,
  toOwner: ContentOwner
) => {
  const rows = await repos.contentUpdates.list(fromOwner)
  const createdAt = parseUtc(now())
  return repos.contentUpdates.appendMany(
    rows.map((row) => ({
      id: uuidV7(),
      ownerKind: toOwner.kind,
      ownerId: toOwner.id,
      update: row.update,
      createdAt,
    }))
  )
}

// Copies the source's mention rows onto the copy, pointing each target where `rewrite` says.
export const copyMentions = async (
  repos: Repos,
  from: MentionSourceKey,
  to: MentionSourceKey,
  rewrite: (targetKey: MentionTargetKey) => MentionTargetKey = (targetKey) => targetKey
) => {
  const rows = await repos.mentions.listForSource(from)
  return repos.mentions.insertMany(
    rows.flatMap((row) => {
      const targetKey = rewrite(row.targetKey)
      return targetKey === to
        ? []
        : [{ id: mentionId(to, targetKey), sourceKey: to, targetKey, blockId: row.blockId }]
    })
  )
}

export const copyFileRefs = async (repos: Repos, from: FileRefSourceKey, to: FileRefSourceKey) => {
  const rows = await repos.fileRefs.listForSource(from)
  return repos.fileRefs.insertMany(
    rows.map((row) => ({
      id: fileRefId(to, row.fileId),
      sourceKey: to,
      fileId: row.fileId,
      blockId: row.blockId,
    }))
  )
}

import { now, parseUtc } from "@knight-os/core/datetime"
import type { FileOwnerKey } from "../domain/files"
import { keyBetween, keysAfter } from "../domain/sort-keys"
import { deletionKey } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { FileUsedElsewhereError } from "./errors"

// Pending rows come back too, so a collaborator's block shows an upload in progress, not a missing file.
export const getFile = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.files.byId(input.id)

export const getFilesByIds = (ctx: UseCaseContext, input: { ids: readonly string[] }) =>
  ctx.repos.files.listLiveByIds(input.ids)

export const listFilesForOwner = (ctx: UseCaseContext, input: { ownerKey: FileOwnerKey }) =>
  ctx.repos.fileLinks.forOwner(input.ownerKey)

export const attachFile = (
  ctx: UseCaseContext,
  input: { fileId: string; ownerKey: FileOwnerKey }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.files.byIdReady(input.fileId))) return false
    if (!(await repos.files.isLiveOwner(input.ownerKey))) return false
    const sortKey = keyBetween(await repos.fileLinks.lastSortKey(input.ownerKey), null)
    const attached = await repos.fileLinks.attach(
      input.fileId,
      input.ownerKey,
      sortKey,
      parseUtc(now())
    )
    await repos.files.clearOrphanedAt([input.fileId])
    return attached
  })

export const detachFile = (
  ctx: UseCaseContext,
  input: { fileId: string; ownerKey: FileOwnerKey }
) => ctx.repos.fileLinks.detach(input.fileId, input.ownerKey)

// Links missing from the request keep their relative order after the requested ones,
// so a stale client list never drops a file from the tray.
export const reorderOwnerFiles = (
  ctx: UseCaseContext,
  input: { ownerKey: FileOwnerKey; fileIds: readonly string[] }
) =>
  ctx.withTransaction(async (repos) => {
    const current = await repos.fileLinks.forOwner(input.ownerKey)
    const currentIds = current.map(({ link }) => link.fileId)
    const present = new Set(currentIds)
    const requested = [...new Set(input.fileIds)].filter((fileId) => present.has(fileId))
    const placed = new Set(requested)
    const ordered = [...requested, ...currentIds.filter((fileId) => !placed.has(fileId))]
    const keys = keysAfter(null, ordered.length)
    for (const [index, fileId] of ordered.entries()) {
      await repos.fileLinks.updateSortKey(fileId, input.ownerKey, keys[index]!)
    }
    return repos.fileLinks.forOwner(input.ownerKey)
  })

// A tray passes its own owner, so a list that went stale can't delete a file another item or
// a body started using since it was read.
export const softDeleteFile = (
  ctx: UseCaseContext,
  input: { id: string; onlyOwnerKey?: FileOwnerKey }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.files.byId(input.id))) return false
    if (
      input.onlyOwnerKey !== undefined &&
      (await repos.fileLinks.isUsedOutside(input.id, input.onlyOwnerKey))
    ) {
      throw new FileUsedElsewhereError()
    }
    return repos.deletions.mark(deletionKey("file", input.id), parseUtc(now()))
  })

export const restoreFile = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.files.byIdIncludingDeleted(input.id))) return false
    const key = deletionKey("file", input.id)
    if (!(await repos.deletions.has(key))) return false
    return repos.deletions.unmark(key)
  })

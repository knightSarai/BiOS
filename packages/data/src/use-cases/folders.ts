import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, NotFoundError } from "@knight-os/core/errors"
import type { OwnerKey } from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import {
  canMoveFolder,
  indexFolders,
  isMovableFolder,
  ownerOfFolder,
  pathTo,
  ROOT_FOLDER_ID,
  subtreeFolderIds,
} from "../domain/tree"
import type { Repos } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { folderLabelInTx } from "./documents"
import {
  FolderLoopError,
  IdTakenError,
  SystemFolderChangeError,
  SystemFolderMoveError,
} from "./errors"

export type FolderMove = {
  folderId: string
  previous: { parentId: string; sortKey: string; followsOwner: boolean }
  expected: { parentId: string; sortKey: string }
  attachedOwner: OwnerKey | null
  attachedDocumentIds: string[]
}

const nextSortKeyIn = async (repos: Repos, parentId: string) =>
  keyBetween(await repos.folders.lastSortKey(parentId), null)

const requireParent = async (repos: Repos, parentId: string) => {
  if (parentId === ROOT_FOLDER_ID) return
  if (!(await repos.folders.byId(parentId))) {
    throw new NotFoundError("That folder no longer exists.")
  }
}

export const listFolders = (ctx: UseCaseContext) => ctx.repos.folders.list()

export const getFolder = async (ctx: UseCaseContext, input: { id: string }) => {
  const folders = await ctx.repos.folders.list()
  const folder = folders.find((row) => row.id === input.id)
  if (!folder) return null
  return { folder, path: pathTo(input.id, indexFolders(folders)) }
}

export const createFolder = (
  ctx: UseCaseContext,
  input: { id?: string; parentId?: string; name: string }
) => {
  const id = input.id ?? uuidV7()
  const parentId = input.parentId ?? ROOT_FOLDER_ID
  if (id === ROOT_FOLDER_ID || id === parentId) throw new BadRequestError("Invalid folder id.")
  return ctx.withTransaction(async (repos) => {
    if (await repos.folders.existsIncludingDeleted(id)) throw new IdTakenError(id)
    await requireParent(repos, parentId)
    const timestamp = parseUtc(now())
    return repos.folders.insert({
      id,
      parentId,
      name: input.name.trim() || "Untitled folder",
      sortKey: await nextSortKeyIn(repos, parentId),
      role: "plain",
      ownerKey: null,
      followsOwner: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  })
}

// A name the user gives stops the folder following its entity's name.
export const renameFolder = (ctx: UseCaseContext, input: { id: string; name: string }) =>
  ctx.withTransaction(async (repos) => {
    const folder = await repos.folders.byId(input.id)
    if (!folder) return null
    if (!isMovableFolder(folder)) throw new SystemFolderChangeError("renamed")
    const name = input.name.trim()
    if (name === "" || name === folder.name) return folder
    return repos.folders.update(input.id, {
      name,
      followsOwner: false,
      updatedAt: parseUtc(now()),
    })
  })

// Leaving an entity's folder keeps that entity attached to every document that goes with it.
export const moveFolder = (
  ctx: UseCaseContext,
  input: { folderId: string; parentId: string; sortKey?: string }
) =>
  ctx.withTransaction(async (repos) => {
    const folder = await repos.folders.byId(input.folderId)
    if (!folder) return null
    if (!isMovableFolder(folder)) throw new SystemFolderMoveError()
    await requireParent(repos, input.parentId)
    const folders = await repos.folders.list()
    const byId = indexFolders(folders)
    if (!canMoveFolder(input.folderId, input.parentId, byId)) throw new FolderLoopError()
    const fromOwner = folder.ownerKey ? null : ownerOfFolder(folder.parentId, byId)
    const toOwner = ownerOfFolder(input.parentId, byId)
    const timestamp = parseUtc(now())
    const sortKey = input.sortKey ?? (await nextSortKeyIn(repos, input.parentId))
    await repos.folders.update(input.folderId, {
      parentId: input.parentId,
      sortKey,
      ...(folder.parentId === input.parentId ? {} : { followsOwner: false }),
      updatedAt: timestamp,
    })
    const attachedDocumentIds: string[] = []
    if (fromOwner && fromOwner !== toOwner) {
      const documents = await repos.documents.inFolders(
        subtreeFolderIds(input.folderId, folders, { stopAtOtherOwners: true })
      )
      for (const document of documents) {
        if (await repos.attachments.attach(document.id, fromOwner, timestamp)) {
          attachedDocumentIds.push(document.id)
        }
      }
    }
    const move: FolderMove = {
      folderId: input.folderId,
      previous: {
        parentId: folder.parentId,
        sortKey: folder.sortKey,
        followsOwner: folder.followsOwner,
      },
      expected: { parentId: input.parentId, sortKey },
      attachedOwner: attachedDocumentIds.length > 0 ? fromOwner : null,
      attachedDocumentIds,
    }
    return { move, targetLabel: await folderLabelInTx(repos, input.parentId) }
  })

// A folder moved again since leaves this undo with nothing to put back.
export const undoFolderMove = (ctx: UseCaseContext, input: { move: FolderMove }) =>
  ctx.withTransaction(async (repos) => {
    const { move } = input
    const folder = await repos.folders.byId(move.folderId)
    if (!folder) return
    if (!isMovableFolder(folder)) throw new SystemFolderMoveError()
    if (folder.parentId !== move.expected.parentId || folder.sortKey !== move.expected.sortKey) {
      return
    }
    await requireParent(repos, move.previous.parentId)
    const byId = indexFolders(await repos.folders.list())
    if (!canMoveFolder(move.folderId, move.previous.parentId, byId)) throw new FolderLoopError()
    await repos.folders.update(move.folderId, { ...move.previous, updatedAt: parseUtc(now()) })
    const owner = move.attachedOwner
    if (!owner) return
    for (const documentId of move.attachedDocumentIds) {
      await repos.attachments.detach(documentId, owner)
    }
  })

export const reorderFolder = (ctx: UseCaseContext, input: { id: string; sortKey: string }) =>
  ctx.repos.folders.update(input.id, { sortKey: input.sortKey, updatedAt: parseUtc(now()) })

// One marker hides the folder, everything under it and the links of what it holds.
export const deleteFolder = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    const folder = await repos.folders.byId(input.id)
    if (!folder) return null
    if (!isMovableFolder(folder)) throw new SystemFolderChangeError("deleted")
    await repos.deletions.mark(deletionKey("folder", input.id), parseUtc(now()))
    return { id: input.id }
  })

export const restoreFolder = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    const folder = await repos.folders.byIdIncludingDeleted(input.id)
    if (!folder || !(await repos.deletions.has(deletionKey("folder", input.id)))) return false
    await repos.deletions.unmark(deletionKey("folder", input.id))
    const siblings = (await repos.folders.children(folder.parentId)).filter(
      (row) => row.id !== input.id
    )
    if (siblings.some((row) => row.sortKey === folder.sortKey)) {
      const last = siblings.reduce<string | null>(
        (max, row) => (max === null || row.sortKey > max ? row.sortKey : max),
        null
      )
      await repos.folders.update(input.id, {
        sortKey: keyBetween(last, null),
        updatedAt: parseUtc(now()),
      })
    }
    return true
  })

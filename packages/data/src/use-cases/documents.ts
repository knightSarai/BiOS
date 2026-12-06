import { now, parseUtc } from "@knight-os/core/datetime"
import { NotFoundError } from "@knight-os/core/errors"
import type { OwnerKey } from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import { DEFAULT_DOCUMENT_ICON } from "../domain/stored-icon"
import { indexFolders, ownerOfFolder, pathTo, ROOT_FOLDER_ID } from "../domain/tree"
import type { Repos } from "../repositories"
import type { ContentOwner } from "../schema/content-updates"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { DocumentRow } from "../schema/notebook"
import {
  contentHeadOf,
  copyFileRefs,
  copyMentions,
  copyOwnerContent,
  renameOwnerContent,
  seedOwnerContent,
} from "./content"
import type { UseCaseContext } from "./context"
import { describeOwnerKeyInTx, ownerLabel } from "./entity-folders"
import { IdTakenError } from "./errors"

export type DocumentMove = {
  documentId: string
  previous: { folderId: string; sortKey: string }
  expected: { folderId: string; sortKey: string }
  attachedOwner: OwnerKey | null
  removedAttachment: OwnerKey | null
}

const documentOwner = (id: string): ContentOwner => ({ kind: "document", id })

const requireFolder = async (repos: Repos, folderId: string) => {
  if (folderId === ROOT_FOLDER_ID) return
  if (!(await repos.folders.byId(folderId))) {
    throw new NotFoundError("That folder no longer exists.")
  }
}

const nextSortKeyIn = async (repos: Repos, folderId: string) =>
  keyBetween(await repos.documents.lastSortKey(folderId), null)

export const folderLabelInTx = async (repos: Repos, folderId: string) => {
  const path = pathTo(folderId, indexFolders(await repos.folders.list()))
  return path.length > 0
    ? path.map((folder) => folder.name).join(" / ")
    : "the top of the notebook"
}

// Seeds the title into the body in the same transaction, so nobody ever opens it untitled.
export const insertDocumentInTx = async (
  repos: Repos,
  input: { id: string; folderId: string; title: string }
): Promise<DocumentRow> => {
  const timestamp = parseUtc(now())
  const owner = documentOwner(input.id)
  const seeded = input.title !== "" && (await seedOwnerContent(repos, owner, input.title))
  return repos.documents.insert({
    id: input.id,
    title: input.title,
    folderId: input.folderId,
    sortKey: await nextSortKeyIn(repos, input.folderId),
    icon: DEFAULT_DOCUMENT_ICON,
    excerpt: "",
    derivedFrom: seeded ? await contentHeadOf(repos, owner) : null,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
}

export const listDocuments = (ctx: UseCaseContext) => ctx.repos.documents.list()

export const getDocument = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.documents.byId(input.id)

export const createDocument = (
  ctx: UseCaseContext,
  input: { id?: string; folderId?: string; title?: string }
) => {
  const id = input.id ?? uuidV7()
  const folderId = input.folderId ?? ROOT_FOLDER_ID
  return ctx.withTransaction(async (repos) => {
    if (await repos.documents.existsIncludingDeleted(id)) throw new IdTakenError(id)
    await requireFolder(repos, folderId)
    return insertDocumentInTx(repos, { id, folderId, title: (input.title ?? "").trim() })
  })
}

export const renameDocument = (ctx: UseCaseContext, input: { id: string; title: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.documents.byId(input.id))) return null
    const title = input.title.trim()
    await renameOwnerContent(repos, documentOwner(input.id), title)
    return repos.documents.update(input.id, {
      title,
      derivedFrom: await contentHeadOf(repos, documentOwner(input.id)),
      updatedAt: parseUtc(now()),
    })
  })

// Leaving an entity's folder keeps that entity as an attachment, so tidying never loses a link.
export const moveDocument = (
  ctx: UseCaseContext,
  input: { documentId: string; folderId: string; sortKey?: string }
) =>
  ctx.withTransaction(async (repos) => {
    const document = await repos.documents.byId(input.documentId)
    if (!document) return null
    await requireFolder(repos, input.folderId)
    const byId = indexFolders(await repos.folders.list())
    const fromOwner = ownerOfFolder(document.folderId, byId)
    const toOwner = ownerOfFolder(input.folderId, byId)
    const timestamp = parseUtc(now())
    const sortKey = input.sortKey ?? (await nextSortKeyIn(repos, input.folderId))
    await repos.documents.update(input.documentId, {
      folderId: input.folderId,
      sortKey,
      updatedAt: timestamp,
    })
    let attachedOwner: OwnerKey | null = null
    let removedAttachment: OwnerKey | null = null
    if (fromOwner && fromOwner !== toOwner) {
      if (await repos.attachments.attach(input.documentId, fromOwner, timestamp)) {
        attachedOwner = fromOwner
      }
    }
    if (toOwner && toOwner !== fromOwner) {
      if (await repos.attachments.detach(input.documentId, toOwner)) removedAttachment = toOwner
    }
    const move: DocumentMove = {
      documentId: input.documentId,
      previous: { folderId: document.folderId, sortKey: document.sortKey },
      expected: { folderId: input.folderId, sortKey },
      attachedOwner,
      removedAttachment,
    }
    const attached = attachedOwner ? await describeOwnerKeyInTx(repos, attachedOwner) : null
    return {
      move,
      targetLabel: await folderLabelInTx(repos, input.folderId),
      attachedLabel: attached ? ownerLabel(attached) : null,
    }
  })

// A document moved again since leaves this undo with nothing to put back.
export const undoDocumentMove = (ctx: UseCaseContext, input: { move: DocumentMove }) =>
  ctx.withTransaction(async (repos) => {
    const { move } = input
    const document = await repos.documents.byId(move.documentId)
    if (!document) return
    if (
      document.folderId !== move.expected.folderId ||
      document.sortKey !== move.expected.sortKey
    ) {
      return
    }
    await requireFolder(repos, move.previous.folderId)
    const timestamp = parseUtc(now())
    await repos.documents.update(move.documentId, {
      folderId: move.previous.folderId,
      sortKey: move.previous.sortKey,
      updatedAt: timestamp,
    })
    if (move.attachedOwner) await repos.attachments.detach(move.documentId, move.attachedOwner)
    if (move.removedAttachment) {
      await repos.attachments.attach(move.documentId, move.removedAttachment, timestamp)
    }
  })

export const setDocumentIcon = (
  ctx: UseCaseContext,
  input: { id: string; icon: string | null }
) => ctx.repos.documents.update(input.id, { icon: input.icon, updatedAt: parseUtc(now()) })

// The copy sits right after its source, with the same body and the same mentions.
export const duplicateDocument = (
  ctx: UseCaseContext,
  input: { id: string; copyId?: string }
) => {
  const copyId = input.copyId ?? uuidV7()
  return ctx.withTransaction(async (repos) => {
    const source = await repos.documents.byId(input.id)
    if (!source) return null
    if (await repos.documents.existsIncludingDeleted(copyId)) throw new IdTakenError(copyId)
    const next = (await repos.documents.inFolder(source.folderId))
      .map((row) => row.sortKey)
      .filter((key) => key > source.sortKey)
      .sort()[0]
    await copyOwnerContent(repos, documentOwner(source.id), documentOwner(copyId))
    await copyMentions(repos, `document:${source.id}`, `document:${copyId}`)
    await copyFileRefs(repos, `document:${source.id}`, `document:${copyId}`)
    const timestamp = parseUtc(now())
    const copied = await repos.documents.insert({
      id: copyId,
      title: source.title,
      folderId: source.folderId,
      sortKey: keyBetween(source.sortKey, next ?? null),
      icon: source.icon,
      excerpt: source.excerpt,
      derivedFrom: await contentHeadOf(repos, documentOwner(copyId)),
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    return copied
  })
}

export const deleteDocument = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.documents.byId(input.id))) return null
    await repos.deletions.mark(deletionKey("document", input.id), parseUtc(now()))
    return { id: input.id }
  })

// Something created in the gap may have taken the old place; the restored one goes last.
export const restoreDocument = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    const document = await repos.documents.byIdIncludingDeleted(input.id)
    if (!document || !(await repos.deletions.has(deletionKey("document", input.id)))) return false
    await repos.deletions.unmark(deletionKey("document", input.id))
    const siblings = (await repos.documents.inFolder(document.folderId)).filter(
      (row) => row.id !== input.id
    )
    if (siblings.some((row) => row.sortKey === document.sortKey)) {
      const last = siblings.reduce<string | null>(
        (max, row) => (max === null || row.sortKey > max ? row.sortKey : max),
        null
      )
      await repos.documents.update(input.id, {
        sortKey: keyBetween(last, null),
        updatedAt: parseUtc(now()),
      })
    }
    return true
  })

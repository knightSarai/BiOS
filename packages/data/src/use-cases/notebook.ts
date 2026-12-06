import { isCivilDate, now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { activityKey } from "../domain/areas"
import { dailyNoteLocation, type DailyNoteFormat } from "../domain/daily-note"
import { ownerKeyOf, type Owner, type OwnerKey } from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import {
  indexFolders,
  ownerOfFolder,
  pathTo,
  ROOT_FOLDER_ID,
  subtreeFolderIds,
} from "../domain/tree"
import type { Repos } from "../repositories"
import { uuidV7 } from "../schema/helpers"
import type { DocumentRow, FolderRow, MentionSourceKey } from "../schema/notebook"
import type { UseCaseContext } from "./context"
import { insertDocumentInTx } from "./documents"
import {
  describeOwnerKeyInTx,
  ensureEntityFolderInTx,
  type OwnerSummary,
} from "./entity-folders"
import { IdTakenError } from "./errors"

export type DocumentSummary = Pick<
  DocumentRow,
  "id" | "title" | "icon" | "updatedAt" | "folderId" | "excerpt"
> & { path: string[] }

export type MentionSource =
  | { kind: "document"; document: DocumentSummary }
  | { kind: "owner"; owner: OwnerSummary }

const summarizeDocuments = (
  documents: readonly DocumentRow[],
  folders: readonly FolderRow[]
): DocumentSummary[] => {
  const byId = indexFolders(folders)
  return documents.map((document) => ({
    id: document.id,
    title: document.title,
    icon: document.icon,
    updatedAt: document.updatedAt,
    folderId: document.folderId,
    excerpt: document.excerpt,
    path: pathTo(document.folderId, byId).map((folder) => folder.name),
  }))
}

const byNewest = (a: DocumentRow, b: DocumentRow) => b.updatedAt.localeCompare(a.updatedAt)

// A folder whose entity is gone reads as an ordinary folder; the link stays for Undo.
export const getNotebookTree = async (ctx: UseCaseContext) => {
  const [folders, documents, areas, activities, goals] = await Promise.all([
    ctx.repos.folders.list(),
    ctx.repos.documents.list(),
    ctx.repos.areas.list(),
    ctx.repos.activities.list(),
    ctx.repos.goals.list(),
  ])
  const liveOwners = new Set<string>([
    ...areas.map((row) => ownerKeyOf({ kind: "area", id: row.id })),
    ...activities.map((row) => ownerKeyOf({ kind: "activity", id: row.id })),
    ...goals.map((row) => ownerKeyOf({ kind: "goal", id: row.id })),
  ])
  return {
    folders: folders.map((folder) => ({
      ...folder,
      ownerKey: folder.ownerKey && liveOwners.has(folder.ownerKey) ? folder.ownerKey : null,
    })),
    documents,
  }
}

export const getEntityDocuments = async (ctx: UseCaseContext, input: { owner: Owner }) => {
  const { repos } = ctx
  const ownerKey = ownerKeyOf(input.owner)
  const [folders, folder, attachments] = await Promise.all([
    repos.folders.list(),
    repos.folders.byOwner(ownerKey),
    repos.attachments.forOwner(ownerKey),
  ])
  const inFolder = folder
    ? await repos.documents.inFolders(
        subtreeFolderIds(folder.id, folders, { stopAtOtherOwners: true })
      )
    : []
  const inFolderIds = new Set(inFolder.map((document) => document.id))
  const attached = (
    await Promise.all(attachments.map((attachment) => repos.documents.byId(attachment.documentId)))
  ).filter(
    (document): document is DocumentRow => document !== null && !inFolderIds.has(document.id)
  )
  return {
    folder,
    folderPath: folder ? pathTo(folder.id, indexFolders(folders)).map((row) => row.name) : [],
    inFolder: summarizeDocuments(inFolder.sort(byNewest), folders),
    attached: summarizeDocuments(attached.sort(byNewest), folders),
  }
}

const describeSource = async (
  repos: Repos,
  sourceKey: MentionSourceKey,
  folders: readonly FolderRow[]
): Promise<MentionSource | null> => {
  const separator = sourceKey.indexOf(":")
  const kind = sourceKey.slice(0, separator)
  const id = sourceKey.slice(separator + 1)
  if (kind === "document") {
    const document = await repos.documents.byId(id)
    return document
      ? { kind: "document", document: summarizeDocuments([document], folders)[0]! }
      : null
  }
  const owner = await describeOwnerKeyInTx(repos, sourceKey)
  return owner ? { kind: "owner", owner } : null
}

export const getDocumentDetails = async (
  ctx: UseCaseContext,
  input: { documentId: string }
) => {
  const { repos } = ctx
  const document = await repos.documents.byId(input.documentId)
  if (!document) return null
  const [folders, attachments, backlinks] = await Promise.all([
    repos.folders.list(),
    repos.attachments.forDocument(input.documentId),
    repos.mentions.backlinksTo(`document:${input.documentId}`),
  ])
  const byId = indexFolders(folders)
  const ownerKey = ownerOfFolder(document.folderId, byId)
  const belongsTo = ownerKey ? await describeOwnerKeyInTx(repos, ownerKey) : null
  const attachedTo = (
    await Promise.all(
      attachments
        .filter((attachment) => attachment.ownerKey !== ownerKey)
        .map((attachment) => describeOwnerKeyInTx(repos, attachment.ownerKey))
    )
  ).filter((owner): owner is OwnerSummary => owner !== null)
  const mentionedIn = (
    await Promise.all(backlinks.map((link) => describeSource(repos, link.sourceKey, folders)))
  ).filter((source): source is MentionSource => source !== null)
  return {
    document: summarizeDocuments([document], folders)[0]!,
    folderPath: pathTo(document.folderId, byId),
    belongsTo,
    attachedTo,
    mentionedIn,
  }
}

export const listOwners = async (ctx: UseCaseContext): Promise<OwnerSummary[]> => {
  const [areas, activities, goals] = await Promise.all([
    ctx.repos.areas.list(),
    ctx.repos.activities.list(),
    ctx.repos.goals.list(),
  ])
  const areaById = new Map(areas.map((area) => [area.id, area]))
  return [
    ...activities.map(
      (activity): OwnerSummary => ({
        kind: "activity",
        id: activity.id,
        ownerKey: ownerKeyOf({ kind: "activity", id: activity.id }),
        title: activity.title,
        activityKey: activityKey(areaById.get(activity.areaId)?.key ?? "?", activity.number),
        status: activity.status,
        areaId: activity.areaId,
        areaName: areaById.get(activity.areaId)?.name ?? "",
      })
    ),
    ...goals.map(
      (goal): OwnerSummary => ({
        kind: "goal",
        id: goal.id,
        ownerKey: ownerKeyOf({ kind: "goal", id: goal.id }),
        title: goal.title,
        status: goal.status,
        icon: goal.icon,
      })
    ),
    ...areas.map(
      (area): OwnerSummary => ({
        kind: "area",
        id: area.id,
        ownerKey: ownerKeyOf({ kind: "area", id: area.id }),
        title: area.name,
        color: area.color,
      })
    ),
  ]
}

export const createDocumentForOwner = (
  ctx: UseCaseContext,
  input: { owner: Owner; documentId?: string }
) => {
  const id = input.documentId ?? uuidV7()
  return ctx.withTransaction(async (repos) => {
    if (await repos.documents.existsIncludingDeleted(id)) throw new IdTakenError(id)
    const folder = await ensureEntityFolderInTx(repos, input.owner)
    return insertDocumentInTx(repos, { id, folderId: folder.id, title: "" })
  })
}

const findOrCreatePlainChild = async (repos: Repos, parentId: string, name: string) => {
  const existing = (await repos.folders.children(parentId)).find(
    (row) => row.role === "plain" && row.name === name
  )
  if (existing) return existing
  const timestamp = parseUtc(now())
  return repos.folders.insert({
    id: uuidV7(),
    parentId,
    name,
    sortKey: keyBetween(await repos.folders.lastSortKey(parentId), null),
    role: "plain",
    ownerKey: null,
    followsOwner: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
}

// The lookup, the folders, the row and its titled body share one transaction, so a second
// caller opening Today lands on the same page and never sees it untitled.
export const ensureDailyNote = (
  ctx: UseCaseContext,
  input: { date: string; format: DailyNoteFormat; documentId?: string }
) => {
  if (!isCivilDate(input.date)) throw new BadRequestError("Use a date like 2026-11-07.")
  const location = dailyNoteLocation(input.date, input.format)
  return ctx.withTransaction(async (repos) => {
    let folderId = ROOT_FOLDER_ID
    for (const name of location.folders) {
      folderId = (await findOrCreatePlainChild(repos, folderId, name)).id
    }
    const existing = (await repos.documents.inFolder(folderId)).find(
      (row) => row.title === location.title
    )
    if (existing) return existing
    const id = input.documentId ?? uuidV7()
    if (await repos.documents.existsIncludingDeleted(id)) throw new IdTakenError(id)
    return insertDocumentInTx(repos, { id, folderId, title: location.title })
  })
}

export const attachDocument = (
  ctx: UseCaseContext,
  input: { documentId: string; ownerKey: OwnerKey }
) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.documents.byId(input.documentId))) return false
    return repos.attachments.attach(input.documentId, input.ownerKey, parseUtc(now()))
  })

export const detachDocument = async (
  ctx: UseCaseContext,
  input: { documentId: string; ownerKey: OwnerKey }
) => {
  await ctx.repos.attachments.detach(input.documentId, input.ownerKey)
}

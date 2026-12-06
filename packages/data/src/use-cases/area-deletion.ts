import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"
import { activityKey, isDefaultArea } from "../domain/areas"
import { sameCanonicalJson } from "../domain/canonical-json"
import { activityFolderName, ownerKeyOf } from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import {
  canMoveFolder,
  indexFolders,
  isSameOrInside,
  pathTo,
  ROOT_FOLDER_ID,
  subtreeFolderIds,
  type TreeFolder,
} from "../domain/tree"
import type { Repos } from "../repositories"
import { deletionKey } from "../schema/helpers"
import {
  AREAS_FOLDER_ID,
  areaActivitiesFolderId,
  ownerFolderId,
  type FolderRow,
} from "../schema/notebook"
import type { UseCaseContext } from "./context"
import { ensureEntityFolderInTx, ensureSystemFolderInTx } from "./entity-folders"

export type AreaFolderChange = {
  id: string
  change: "follow" | "release" | "trash"
  name: string
  parentId: string
  toName: string
  toParentId: string
}

// Everything deleting the area does, in the order it does it. The delete applies exactly
// this, so a preview of the plan is a preview of the outcome.
export type AreaDeletionPlan = {
  areaId: string
  intoAreaId: string
  areaFolder: { id: string; followsOwner: boolean } | null
  destination: { folderId: string; path: string[]; created: boolean } | null
  destinationActivities: { folderId: string; parentId: string; created: boolean } | null
  activities: { id: string; toNumber: number }[]
  folderChanges: AreaFolderChange[]
  carriedFolders: { id: string; parentId: string }[]
  documents: { id: string; folderId: string; stays: boolean }[]
  detached: { documentId: string; live: boolean }[]
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const planInTx = async (repos: Repos, input: { id: string; intoAreaId: string }) => {
  if (input.id === input.intoAreaId) throw new BadRequestError("Pick another area to move to.")
  if (isDefaultArea(input.id)) throw new BadRequestError("The first area can't be deleted.")
  const [area, into] = await Promise.all([
    repos.areas.byId(input.id),
    repos.areas.byId(input.intoAreaId),
  ])
  if (!area || !into) throw new NotFoundError("That area no longer exists.")

  const areaKey = ownerKeyOf({ kind: "area", id: area.id })
  const intoKey = ownerKeyOf({ kind: "area", id: into.id })
  const [folders, areaFolder, intoFolder, activities, highest, attachments, liveAttachments] =
    await Promise.all([
      repos.folders.list(),
      repos.folders.byOwner(areaKey),
      repos.folders.byOwner(intoKey),
      repos.activities.listByAreaOrderedByNumber(area.id),
      repos.activities.maxNumberInArea(into.id),
      repos.attachments.forOwnerIncludingDeleted(areaKey),
      repos.attachments.forOwner(areaKey),
    ])
  const activityFolders = await Promise.all(
    activities.map((row) => repos.folders.byOwner(ownerKeyOf({ kind: "activity", id: row.id })))
  )
  const stored = indexFolders(folders)
  const followingFolders = activityFolders.filter(
    (folder): folder is FolderRow => folder?.followsOwner === true
  )

  const areaSubtree = areaFolder ? subtreeFolderIds(areaFolder.id, folders) : []
  if (areaFolder && intoFolder && areaSubtree.includes(intoFolder.id)) {
    throw new BadRequestError(
      `${into.name}'s folder is inside ${area.name}'s folder. Move it out in the Notebook first.`
    )
  }

  const placed = new Map<string, TreeFolder>(stored)
  const addCreated = (id: string, parentId: string) =>
    placed.set(id, { id, parentId, name: "", sortKey: "", role: "plain", ownerKey: null })

  const needsDestination = areaFolder !== null || followingFolders.length > 0
  const createdDestinationId = ownerFolderId(intoKey)
  const areasPath = stored.has(AREAS_FOLDER_ID)
    ? pathTo(AREAS_FOLDER_ID, stored).map((folder) => folder.id)
    : [AREAS_FOLDER_ID]
  const destination = !needsDestination
    ? null
    : intoFolder
      ? {
          folderId: intoFolder.id,
          path: pathTo(intoFolder.id, stored).map((folder) => folder.id),
          created: false,
        }
      : { folderId: createdDestinationId, path: [...areasPath, createdDestinationId], created: true }
  if (destination?.created) {
    if (!stored.has(AREAS_FOLDER_ID)) addCreated(AREAS_FOLDER_ID, ROOT_FOLDER_ID)
    addCreated(destination.folderId, AREAS_FOLDER_ID)
  }

  const destinationActivitiesId = areaActivitiesFolderId(into.id)
  const existingActivities = stored.get(destinationActivitiesId)
  const destinationActivities =
    !destination || followingFolders.length === 0
      ? null
      : existingActivities
        ? { folderId: destinationActivitiesId, parentId: existingActivities.parentId, created: false }
        : { folderId: destinationActivitiesId, parentId: destination.folderId, created: true }
  if (destinationActivities?.created) addCreated(destinationActivitiesId, destinationActivities.parentId)

  const folderChanges: AreaFolderChange[] = []
  const moveTo = (id: string, parentId: string) => placed.set(id, { ...placed.get(id)!, parentId })

  const plannedActivities = activities.map((row, index) => ({
    id: row.id,
    toNumber: highest + 1 + index,
  }))
  for (const [index, row] of activities.entries()) {
    const folder = activityFolders[index]
    if (!folder?.followsOwner || !destinationActivities) continue
    const target = destinationActivities.folderId
    const toParentId =
      folder.parentId !== target && canMoveFolder(folder.id, target, placed)
        ? target
        : folder.parentId
    folderChanges.push({
      id: folder.id,
      change: "follow",
      name: folder.name,
      parentId: folder.parentId,
      toName: activityFolderName(activityKey(into.key, plannedActivities[index]!.toNumber), row.title),
      toParentId,
    })
    moveTo(folder.id, toParentId)
  }

  const involved = new Set([
    ...areaSubtree,
    ...followingFolders.flatMap((folder) => subtreeFolderIds(folder.id, folders)),
  ])
  const documents = await repos.documents.inFolders([...involved])
  const holdsDocuments = new Set(documents.map((row) => row.folderId))
  const trashed = new Set<string>()
  const childrenOf = (parentId: string) =>
    [...placed.values()].filter((folder) => folder.parentId === parentId && !trashed.has(folder.id))
  const isEmpty = (id: string) => childrenOf(id).length === 0 && !holdsDocuments.has(id)

  if (areaFolder && destination) {
    const areaChildren = childrenOf(areaFolder.id).filter((child) => child.role === "area-activities")
    for (const child of [...areaChildren, areaFolder]) {
      const change = isEmpty(child.id) ? "trash" : "release"
      const follows = change === "release" && child.id === areaFolder.id && areaFolder.followsOwner
      const toParentId = follows ? destination.folderId : child.parentId
      folderChanges.push({
        id: child.id,
        change,
        name: child.name,
        parentId: child.parentId,
        toName: child.name,
        toParentId,
      })
      if (change === "trash") trashed.add(child.id)
      else moveTo(child.id, toParentId)
    }
  }

  const changed = new Set(folderChanges.map((folder) => folder.id))
  const liveAttached = new Set(liveAttachments.map((row) => row.documentId))
  const plan: AreaDeletionPlan = {
    areaId: area.id,
    intoAreaId: into.id,
    areaFolder: areaFolder && { id: areaFolder.id, followsOwner: areaFolder.followsOwner },
    destination,
    destinationActivities,
    activities: plannedActivities,
    folderChanges,
    carriedFolders: [...involved]
      .filter((id) => !changed.has(id))
      .map((id) => ({ id, parentId: stored.get(id)!.parentId }))
      .sort(byId),
    documents: documents
      .map((row) => ({
        id: row.id,
        folderId: row.folderId,
        stays: !destination || !isSameOrInside(row.folderId, destination.folderId, placed),
      }))
      .sort(byId),
    detached: attachments.map((row) => ({
      documentId: row.documentId,
      live: liveAttached.has(row.documentId),
    })),
  }
  return { plan, into }
}

export const planAreaDeletion = (ctx: UseCaseContext, input: { id: string; intoAreaId: string }) =>
  ctx.withTransaction(async (repos) => (await planInTx(repos, input)).plan)

const applyInTx = async (repos: Repos, plan: AreaDeletionPlan) => {
  const timestamp = parseUtc(now())
  if (plan.destination) await ensureEntityFolderInTx(repos, { kind: "area", id: plan.intoAreaId })
  if (plan.destination && plan.destinationActivities) {
    await ensureSystemFolderInTx(repos, {
      role: "area-activities",
      areaId: plan.intoAreaId,
      parentId: plan.destination.folderId,
    })
  }
  for (const activity of plan.activities) {
    await repos.activities.update(activity.id, {
      areaId: plan.intoAreaId,
      number: activity.toNumber,
      updatedAt: timestamp,
    })
  }
  for (const folder of plan.folderChanges) {
    if (folder.change === "trash") {
      await repos.deletions.mark(deletionKey("folder", folder.id), timestamp)
      continue
    }
    const id =
      folder.change === "release" ? await repos.folders.release(folder.id, timestamp) : folder.id
    const moves = folder.toParentId !== folder.parentId
    if (id === null || (!moves && folder.toName === folder.name)) continue
    await repos.folders.update(id, {
      ...(folder.toName === folder.name ? {} : { name: folder.toName }),
      ...(moves
        ? {
            parentId: folder.toParentId,
            sortKey: keyBetween(await repos.folders.lastSortKey(folder.toParentId), null),
          }
        : {}),
      updatedAt: timestamp,
    })
  }
  await repos.attachments.detachAllForOwner(ownerKeyOf({ kind: "area", id: plan.areaId }))
  await repos.deletions.mark(deletionKey("area", plan.areaId), timestamp, plan.intoAreaId)
}

// Given the plan a caller agreed to, the delete refuses if the world no longer matches it.
export const deleteArea = (
  ctx: UseCaseContext,
  input: { id: string; intoAreaId: string; expectedPlan?: AreaDeletionPlan }
) =>
  ctx.withTransaction(async (repos) => {
    const { plan, into } = await planInTx(repos, input)
    if (input.expectedPlan && !sameCanonicalJson(input.expectedPlan, plan)) {
      throw new ConflictError("The area changed since this delete was previewed. Preview it again.")
    }
    await applyInTx(repos, plan)
    return { moved: plan.activities.length, into }
  })

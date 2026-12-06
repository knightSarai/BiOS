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
  subtreeFolderIds,
  type TreeFolder,
} from "../domain/tree"
import type { Repos } from "../repositories"
import { deletionKey } from "../schema/helpers"
import { AREAS_FOLDER_ID, ownerFolderId, type FolderRow } from "../schema/notebook"
import type { UseCaseContext } from "./context"
import {
  describeOwnerInTx,
  ownerFolderPlacement,
  placeFolderInTx,
  planFolderPlacementInTx,
  systemFolderPlacement,
  type FolderPlacement,
  type FolderPlacementStep,
} from "./entity-folders"

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const lastKeyOf = (keys: string[]) =>
  keys.reduce<string | null>((last, key) => (last === null || key > last ? key : last), null)

const planInTx = async (repos: Repos, input: { id: string; intoAreaId: string }) => {
  if (input.id === input.intoAreaId) throw new BadRequestError("Pick another area to move to.")
  if (isDefaultArea(input.id)) throw new BadRequestError("The first area can't be deleted.")
  const [area, into, intoSummary] = await Promise.all([
    repos.areas.byId(input.id),
    repos.areas.byId(input.intoAreaId),
    describeOwnerInTx(repos, { kind: "area", id: input.intoAreaId }),
  ])
  if (!area || !into || !intoSummary) throw new NotFoundError("That area no longer exists.")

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
  const trashed = new Set<string>()
  const childrenOf = (parentId: string) =>
    [...placed.values()].filter((folder) => folder.parentId === parentId && !trashed.has(folder.id))
  const nextSortKey = (parentId: string) =>
    keyBetween(lastKeyOf(childrenOf(parentId).map((folder) => folder.sortKey)), null)
  const moveTo = (id: string, parentId: string, sortKey: string) =>
    placed.set(id, { ...placed.get(id)!, parentId, sortKey })

  const folderSteps: FolderPlacementStep[] = []
  const ensure = async (placement: FolderPlacement) => {
    if (placed.has(placement.id)) return
    const step = await planFolderPlacementInTx(repos, placement, nextSortKey(placement.parentId))
    folderSteps.push(step)
    placed.set(step.id, step)
  }

  const needsDestination = areaFolder !== null || followingFolders.length > 0
  const destinationId = intoFolder?.id ?? ownerFolderId(intoKey)
  if (needsDestination && !intoFolder) {
    await ensure(systemFolderPlacement({ role: "areas" }))
    await ensure(ownerFolderPlacement(intoSummary, AREAS_FOLDER_ID))
  }
  const destination = needsDestination
    ? { folderId: destinationId, path: pathTo(destinationId, placed).map((folder) => folder.id) }
    : null

  const activitiesPlacement = systemFolderPlacement({
    role: "area-activities",
    areaId: into.id,
    parentId: destinationId,
  })
  if (destination && followingFolders.length > 0) await ensure(activitiesPlacement)
  const destinationActivities =
    destination && followingFolders.length > 0
      ? { folderId: activitiesPlacement.id, parentId: placed.get(activitiesPlacement.id)!.parentId }
      : null

  const plannedActivities = activities.map((row, index) => ({
    id: row.id,
    toNumber: highest + 1 + index,
  }))
  const follows = activities.flatMap((row, index) => {
    const folder = activityFolders[index]
    if (!folder?.followsOwner || !destinationActivities) return []
    const target = destinationActivities.folderId
    const toParentId =
      folder.parentId !== target && canMoveFolder(folder.id, target, placed)
        ? target
        : folder.parentId
    const toSortKey = toParentId === folder.parentId ? folder.sortKey : nextSortKey(toParentId)
    moveTo(folder.id, toParentId, toSortKey)
    return [
      {
        id: folder.id,
        change: "follow" as const,
        name: folder.name,
        parentId: folder.parentId,
        toName: activityFolderName(activityKey(into.key, plannedActivities[index]!.toNumber), row.title),
        toParentId,
        toSortKey,
        rekeyed: null,
      },
    ]
  })

  const involved = new Set([
    ...areaSubtree,
    ...followingFolders.flatMap((folder) => subtreeFolderIds(folder.id, folders)),
  ])
  const documents = await repos.documents.inFolders([...involved])
  const holdsDocuments = new Set(documents.map((row) => row.folderId))
  const isEmpty = (id: string) => childrenOf(id).length === 0 && !holdsDocuments.has(id)

  const releasable =
    areaFolder && destination
      ? [
          ...childrenOf(areaFolder.id).filter((child) => child.role === "area-activities"),
          placed.get(areaFolder.id)!,
        ]
      : []
  const pointingAt = await Promise.all(
    releasable.map(async (folder) => ({
      folders: await repos.folders.directChildrenIncludingDeleted(folder.id),
      documents: await repos.documents.directInFolderIncludingDeleted(folder.id),
    }))
  )
  // Releasing rekeys the folder and repoints every row inside it, binned ones too, so those
  // rows are part of what the delete changes.
  const rekeyedBy = (id: string, index: number) => ({
    folderIds: [
      ...new Set([
        ...pointingAt[index]!.folders.filter((row) => !placed.has(row.id)).map((row) => row.id),
        ...[...placed.values()].filter((folder) => folder.parentId === id).map((folder) => folder.id),
      ]),
    ].sort(),
    documentIds: pointingAt[index]!.documents.map((row) => row.id).sort(),
  })
  const releases = releasable.map((child, index) => {
    const change = isEmpty(child.id) ? ("trash" as const) : ("release" as const)
    const followsArea = change === "release" && child.id === areaFolder?.id && areaFolder.followsOwner
    const toParentId = followsArea && destination ? destination.folderId : child.parentId
    const toSortKey = toParentId === child.parentId ? child.sortKey : nextSortKey(toParentId)
    const rekeyed = change === "release" ? rekeyedBy(child.id, index) : null
    if (change === "trash") trashed.add(child.id)
    else moveTo(child.id, toParentId, toSortKey)
    return {
      id: child.id,
      change,
      name: child.name,
      parentId: child.parentId,
      toName: child.name,
      toParentId,
      toSortKey,
      rekeyed,
    }
  })
  const folderChanges = [...follows, ...releases]

  const changed = new Set(folderChanges.map((folder) => folder.id))
  const liveAttached = new Set(liveAttachments.map((row) => row.documentId))
  const plan = {
    areaId: area.id,
    intoAreaId: into.id,
    areaFolder: areaFolder && { id: areaFolder.id, followsOwner: areaFolder.followsOwner },
    folderSteps,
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

export type AreaDeletionPlan = Awaited<ReturnType<typeof planAreaDeletion>>

const applyInTx = async (repos: Repos, plan: AreaDeletionPlan) => {
  const timestamp = parseUtc(now())
  for (const step of plan.folderSteps) await placeFolderInTx(repos, step, timestamp)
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
      ...(moves ? { parentId: folder.toParentId, sortKey: folder.toSortKey } : {}),
      updatedAt: timestamp,
    })
  }
  await repos.attachments.detachAllForOwner(ownerKeyOf({ kind: "area", id: plan.areaId }))
  await repos.deletions.mark(deletionKey("area", plan.areaId), timestamp, plan.intoAreaId)
}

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

import { now, parseUtc } from "@knight-os/core/datetime"
import { NotFoundError } from "@knight-os/core/errors"
import { activityKey, type AreaColor } from "../domain/areas"
import type { GoalStatus } from "../domain/goals"
import {
  activityFolderName,
  goalFolderName,
  ownerKeyOf,
  parseOwnerKey,
  type Owner,
  type OwnerKey,
} from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import type { ActivityStatus } from "../domain/status"
import { canMoveFolder, indexFolders, ROOT_FOLDER_ID, type FolderRole } from "../domain/tree"
import type { Repos } from "../repositories"
import { deletionKey } from "../schema/helpers"
import {
  AREAS_FOLDER_ID,
  areaActivitiesFolderId,
  GOALS_FOLDER_ID,
  ownerFolderId,
  type FolderRow,
} from "../schema/notebook"

export type OwnerSummary =
  | { kind: "area"; id: string; ownerKey: OwnerKey; title: string; color: AreaColor }
  | {
      kind: "activity"
      id: string
      ownerKey: OwnerKey
      title: string
      activityKey: string
      status: ActivityStatus
      areaId: string
      areaName: string
    }
  | {
      kind: "goal"
      id: string
      ownerKey: OwnerKey
      title: string
      status: GoalStatus
      icon: string | null
    }

export type SystemFolderSpec =
  | { role: "areas" }
  | { role: "goals" }
  | { role: "area-activities"; areaId: string; parentId: string }

type FolderPlacement = {
  id: string
  parentId: string
  name: string
  role: FolderRole
  ownerKey: OwnerKey | null
  followsOwner: boolean
}

export const describeOwnerInTx = async (
  repos: Repos,
  owner: Owner
): Promise<OwnerSummary | null> => {
  const ownerKey = ownerKeyOf(owner)
  if (owner.kind === "area") {
    const area = await repos.areas.byId(owner.id)
    return area
      ? { kind: "area", id: area.id, ownerKey, title: area.name, color: area.color }
      : null
  }
  if (owner.kind === "activity") {
    const activity = await repos.activities.byId(owner.id)
    if (!activity) return null
    const area = await repos.areas.byId(activity.areaId)
    return {
      kind: "activity",
      id: activity.id,
      ownerKey,
      title: activity.title,
      activityKey: activityKey(area?.key ?? "?", activity.number),
      status: activity.status,
      areaId: activity.areaId,
      areaName: area?.name ?? "",
    }
  }
  const goal = await repos.goals.byId(owner.id)
  return goal
    ? {
        kind: "goal",
        id: goal.id,
        ownerKey,
        title: goal.title,
        status: goal.status,
        icon: goal.icon,
      }
    : null
}

export const describeOwnerKeyInTx = (repos: Repos, key: string) => {
  const owner = parseOwnerKey(key)
  return owner ? describeOwnerInTx(repos, owner) : Promise.resolve(null)
}

export const ownerLabel = (owner: OwnerSummary) =>
  owner.kind === "activity" ? `${owner.activityKey} ${owner.title}` : owner.title

const folderNameFor = (summary: OwnerSummary) => {
  if (summary.kind === "area") return summary.title
  if (summary.kind === "activity") return activityFolderName(summary.activityKey, summary.title)
  return goalFolderName(summary.title)
}

// A derived id that was deleted comes back for its entity. What was inside it stays deleted:
// each item gets its own marker before the folder's is lifted, so nothing returns unasked.
const reviveOrCreate = async (repos: Repos, placement: FolderPlacement): Promise<FolderRow> => {
  const timestamp = parseUtc(now())
  const sortKey = keyBetween(await repos.folders.lastSortKey(placement.parentId), null)
  const fields = {
    parentId: placement.parentId,
    name: placement.name,
    role: placement.role,
    ownerKey: placement.ownerKey,
    followsOwner: placement.followsOwner,
    sortKey,
    updatedAt: timestamp,
  }
  const existing = await repos.folders.byIdIncludingDeleted(placement.id)
  if (!existing) {
    return repos.folders.insert({ id: placement.id, ...fields, createdAt: timestamp })
  }
  for (const child of await repos.folders.directChildrenIncludingDeleted(placement.id)) {
    await repos.deletions.mark(deletionKey("folder", child.id), timestamp)
  }
  for (const document of await repos.documents.directInFolderIncludingDeleted(placement.id)) {
    await repos.deletions.mark(deletionKey("document", document.id), timestamp)
  }
  await repos.deletions.unmark(deletionKey("folder", placement.id))
  const revived = await repos.folders.updateIncludingDeleted(placement.id, fields)
  return revived!
}

const systemFolderPlacement = (spec: SystemFolderSpec): FolderPlacement => {
  const common = { ownerKey: null, followsOwner: false }
  if (spec.role === "areas") {
    return { ...common, id: AREAS_FOLDER_ID, parentId: ROOT_FOLDER_ID, name: "Areas", role: "areas" }
  }
  if (spec.role === "goals") {
    return { ...common, id: GOALS_FOLDER_ID, parentId: ROOT_FOLDER_ID, name: "Goals", role: "goals" }
  }
  return {
    ...common,
    id: areaActivitiesFolderId(spec.areaId),
    parentId: spec.parentId,
    name: "Activities",
    role: "area-activities",
  }
}

export const ensureSystemFolderInTx = async (repos: Repos, spec: SystemFolderSpec) => {
  const placement = systemFolderPlacement(spec)
  return (await repos.folders.byId(placement.id)) ?? reviveOrCreate(repos, placement)
}

const parentFolderIdFor = async (repos: Repos, summary: OwnerSummary): Promise<string> => {
  if (summary.kind === "area") return (await ensureSystemFolderInTx(repos, { role: "areas" })).id
  if (summary.kind === "goal") return (await ensureSystemFolderInTx(repos, { role: "goals" })).id
  const areaFolder = await ensureEntityFolderInTx(repos, { kind: "area", id: summary.areaId })
  const activitiesFolder = await ensureSystemFolderInTx(repos, {
    role: "area-activities",
    areaId: summary.areaId,
    parentId: areaFolder.id,
  })
  return activitiesFolder.id
}

export const ensureEntityFolderInTx = async (repos: Repos, owner: Owner): Promise<FolderRow> => {
  const ownerKey = ownerKeyOf(owner)
  const existing = await repos.folders.byOwner(ownerKey)
  if (existing) return existing
  const summary = await describeOwnerInTx(repos, owner)
  if (!summary) throw new NotFoundError("This item no longer exists.")
  return reviveOrCreate(repos, {
    id: ownerFolderId(ownerKey),
    parentId: await parentFolderIdFor(repos, summary),
    name: folderNameFor(summary),
    role: "plain",
    ownerKey,
    followsOwner: true,
  })
}

// The folder keeps following its entity until the user renames or moves it.
export const syncEntityFolderInTx = async (repos: Repos, owner: Owner) => {
  const folder = await repos.folders.byOwner(ownerKeyOf(owner))
  if (!folder?.followsOwner) return
  const summary = await describeOwnerInTx(repos, owner)
  if (!summary) return
  const name = folderNameFor(summary)
  if (folder.name !== name) {
    await repos.folders.update(folder.id, { name, updatedAt: parseUtc(now()) })
  }
  const parentId = await parentFolderIdFor(repos, summary)
  if (folder.parentId === parentId) return
  if (!canMoveFolder(folder.id, parentId, indexFolders(await repos.folders.list()))) return
  await repos.folders.update(folder.id, {
    parentId,
    sortKey: keyBetween(await repos.folders.lastSortKey(parentId), null),
    updatedAt: parseUtc(now()),
  })
}

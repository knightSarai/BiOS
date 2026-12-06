import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, NotFoundError } from "@knight-os/core/errors"
import {
  AREA_KEY_PATTERN,
  DEFAULT_AREA_ID,
  defaultAreaKey,
  isDefaultArea,
  type AreaColor,
} from "../domain/areas"
import { ownerKeyOf } from "../domain/owners"
import { keyBetween } from "../domain/sort-keys"
import { subtreeFolderIds } from "../domain/tree"
import type { AreaChanges, Repos } from "../repositories"
import type { FolderRow } from "../schema/notebook"
import { deletionKey, uuidV7 } from "../schema/helpers"
import { moveAllToAreaInTx } from "./activities"
import type { UseCaseContext } from "./context"
import { ensureEntityFolderInTx, syncEntityFolderInTx } from "./entity-folders"
import { AreaKeyTakenError, IdTakenError } from "./errors"

const DEFAULT_AREA_NAME = "General"

const requireName = (name: string) => {
  const trimmed = name.trim()
  if (trimmed === "") throw new BadRequestError("Give the area a name.")
  return trimmed
}

const normalizeKey = (key: string) => {
  const normalized = key.trim().toUpperCase()
  if (!AREA_KEY_PATTERN.test(normalized)) {
    throw new BadRequestError("An area key is 2 to 5 letters.")
  }
  return normalized
}

export const listAreas = (ctx: UseCaseContext) => ctx.repos.areas.list()

export const getArea = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.areas.byId(input.id)

export const ensureDefaultArea = (
  ctx: UseCaseContext,
  input: { workspaceName: string }
) =>
  ctx.withTransaction(async (repos) => {
    const active = await repos.areas.byId(DEFAULT_AREA_ID)
    if (active) return active

    const deleted = await repos.areas.byIdIncludingDeleted(DEFAULT_AREA_ID)
    if (deleted) {
      await repos.deletions.unmark(deletionKey("area", DEFAULT_AREA_ID))
      return deleted
    }

    await repos.areas.insertIfMissing({
      id: DEFAULT_AREA_ID,
      workspaceId: ctx.workspaceId,
      key: defaultAreaKey(input.workspaceName),
      name: input.workspaceName.trim() || DEFAULT_AREA_NAME,
      color: "chart-1",
      createdAt: parseUtc(now()),
    })
    await repos.deletions.unmark(deletionKey("area", DEFAULT_AREA_ID))
    const created = await repos.areas.byId(DEFAULT_AREA_ID)
    if (!created) throw new IdTakenError(DEFAULT_AREA_ID)
    return created
  })

export const createArea = (
  ctx: UseCaseContext,
  input: { id?: string; name: string; key: string; color: AreaColor }
) => {
  const key = normalizeKey(input.key)
  const name = requireName(input.name)
  const id = input.id ?? uuidV7()

  return ctx.withTransaction(async (repos) => {
    if (await repos.areas.byKey(key)) throw new AreaKeyTakenError(key)
    if (await repos.areas.byIdIncludingDeleted(id)) throw new IdTakenError(id)

    return repos.areas.insert({
      id,
      workspaceId: ctx.workspaceId,
      key,
      name,
      color: input.color,
      createdAt: parseUtc(now()),
    })
  })
}

export const updateArea = (
  ctx: UseCaseContext,
  input: { id: string; name?: string; color?: AreaColor }
) => {
  const changes: AreaChanges = {
    ...(input.name === undefined ? {} : { name: requireName(input.name) }),
    ...(input.color === undefined ? {} : { color: input.color }),
  }
  if (Object.keys(changes).length === 0) return ctx.repos.areas.byId(input.id)
  return ctx.withTransaction(async (repos) => {
    const area = await repos.areas.update(input.id, changes)
    if (area && changes.name !== undefined) {
      await syncEntityFolderInTx(repos, { kind: "area", id: input.id })
    }
    return area
  })
}

const isEmptyFolder = async (repos: Repos, folderId: string) => {
  const [children, documents] = await Promise.all([
    repos.folders.children(folderId),
    repos.documents.inFolder(folderId),
  ])
  return children.length === 0 && documents.length === 0
}

export type AreaFolderDisposition = "none" | "follows" | "stays"

// The area's folder goes into the other area's folder only while it still follows the area;
// once the user renamed or moved it, it stays where they put it.
export const areaFolderDisposition = (
  areaFolder: Pick<FolderRow, "followsOwner"> | null
): AreaFolderDisposition => {
  if (!areaFolder) return "none"
  return areaFolder.followsOwner ? "follows" : "stays"
}

// Everything deleting the area reaches, by id, so a confirmation can be bound to exactly this set.
export const areaDeletionImpact = async (ctx: UseCaseContext, input: { id: string }) => {
  const { repos } = ctx
  const ownerKey = ownerKeyOf({ kind: "area", id: input.id })
  const [activities, areaFolder, attachments, folders] = await Promise.all([
    repos.activities.list({ areaId: input.id }),
    repos.folders.byOwner(ownerKey),
    repos.attachments.forOwner(ownerKey),
    repos.folders.list(),
  ])
  const folderIds = areaFolder ? subtreeFolderIds(areaFolder.id, folders) : []
  const documents = folderIds.length > 0 ? await repos.documents.inFolders(folderIds) : []
  const activityOwners = new Set(activities.map((row) => ownerKeyOf({ kind: "activity", id: row.id })))
  const followingActivityFolders = folders.filter(
    (folder) => folder.followsOwner && folder.ownerKey !== null && activityOwners.has(folder.ownerKey)
  )
  const withActivities = new Set(
    followingActivityFolders.flatMap((folder) => subtreeFolderIds(folder.id, folders))
  )
  const ownIds = new Set(documents.map((row) => row.id))
  const sorted = (ids: readonly string[]) => [...new Set(ids)].sort()
  const attachedIds = attachments.map((row) => row.documentId)
  return {
    folderDisposition: areaFolderDisposition(areaFolder),
    areaFolder: areaFolder
      ? { id: areaFolder.id, name: areaFolder.name, parentId: areaFolder.parentId }
      : null,
    activityIds: sorted(activities.map((row) => row.id)),
    folderIds: sorted(folderIds),
    documentIds: sorted(documents.map((row) => row.id)),
    documentsWithActivityIds: sorted(
      documents.filter((row) => withActivities.has(row.folderId)).map((row) => row.id)
    ),
    attachedDocumentIds: sorted(attachedIds),
    attachedOnlyDocumentIds: sorted(attachedIds.filter((id) => !ownIds.has(id))),
  }
}

// Activities and the area's own documents go to the other area; documents only attached
// to it stay where they are. A folder the user moved or renamed stays where they put it,
// so nothing written is lost. The derived folder ids are released so the area's id is free.
export const deleteArea = (ctx: UseCaseContext, input: { id: string; intoAreaId: string }) =>
  ctx.withTransaction(async (repos) => {
    if (input.id === input.intoAreaId) throw new BadRequestError("Pick another area to move to.")
    if (isDefaultArea(input.id)) throw new BadRequestError("The first area can't be deleted.")
    const [area, into] = await Promise.all([
      repos.areas.byId(input.id),
      repos.areas.byId(input.intoAreaId),
    ])
    if (!area || !into) throw new NotFoundError("That area no longer exists.")

    const ownerKey = ownerKeyOf({ kind: "area", id: input.id })
    const areaFolder = await repos.folders.byOwner(ownerKey)
    const intoFolder = areaFolder
      ? await ensureEntityFolderInTx(repos, { kind: "area", id: input.intoAreaId })
      : null
    if (
      areaFolder &&
      intoFolder &&
      subtreeFolderIds(areaFolder.id, await repos.folders.list()).includes(intoFolder.id)
    ) {
      throw new BadRequestError(
        `${into.name}'s folder is inside ${area.name}'s folder. Move it out in the Notebook first.`
      )
    }

    const moved = await moveAllToAreaInTx(repos, input.id, input.intoAreaId)
    const timestamp = parseUtc(now())

    if (areaFolder && intoFolder) {
      for (const child of await repos.folders.children(areaFolder.id)) {
        if (child.role !== "area-activities") continue
        if (await isEmptyFolder(repos, child.id)) {
          await repos.deletions.mark(deletionKey("folder", child.id), timestamp)
        } else {
          await repos.folders.release(child.id, timestamp)
        }
      }
      if (await isEmptyFolder(repos, areaFolder.id)) {
        await repos.deletions.mark(deletionKey("folder", areaFolder.id), timestamp)
      } else {
        const releasedId = await repos.folders.release(areaFolder.id, timestamp)
        if (releasedId !== null && areaFolderDisposition(areaFolder) === "follows") {
          await repos.folders.update(releasedId, {
            parentId: intoFolder.id,
            sortKey: keyBetween(await repos.folders.lastSortKey(intoFolder.id), null),
            updatedAt: timestamp,
          })
        }
      }
    }

    await repos.attachments.detachAllForOwner(ownerKey)
    await repos.deletions.mark(deletionKey("area", input.id), timestamp, input.intoAreaId)
    return { moved: moved.length, into }
  })

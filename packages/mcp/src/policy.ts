import type { NormalizedMcpKeyScope } from "@knight-os/auth/services"
import {
  indexFolders,
  ownerOfFolder,
  parseOwnerKey,
  pathTo,
  ROOT_FOLDER_ID,
  subtreeFolderIds,
  type DocumentRow,
  type FolderRow,
  type OwnerKey,
} from "@knight-os/data"
import type { McpServerContext } from "./context"
import { McpToolError, scopeForbidden } from "./errors"

export const isAllAreas = (scope: NormalizedMcpKeyScope) => scope.areaIds === "all"

export const allowedAreaSet = (scope: NormalizedMcpKeyScope): ReadonlySet<string> | null =>
  scope.areaIds === "all" ? null : new Set(scope.areaIds)

export const isAreaAllowed = (scope: NormalizedMcpKeyScope, areaId: string) =>
  scope.areaIds === "all" || scope.areaIds.includes(areaId)

export const canWrite = (scope: NormalizedMcpKeyScope) => scope.permission === "write"

export const assertWrite = (ctx: McpServerContext) => {
  if (!canWrite(ctx.scope)) {
    throw scopeForbidden(
      "This token is read-only.",
      "Tell the user this connection can only read; changes need a write token."
    )
  }
}

export const assertAreaAllowed = (scope: NormalizedMcpKeyScope, areaId: string) => {
  if (!isAreaAllowed(scope, areaId)) {
    throw scopeForbidden(
      "That area is outside this token's scope.",
      "Use get_workspace_overview to see the areas this token can use."
    )
  }
}

export const assertAllAreas = (scope: NormalizedMcpKeyScope) => {
  if (!isAllAreas(scope)) {
    throw scopeForbidden(
      "Creating, renaming or deleting areas needs a token that covers all areas.",
      "Tell the user to make this change in the app or with an all-areas token."
    )
  }
}

export const assertCanManageSchema = (scope: NormalizedMcpKeyScope) => {
  if (!scope.manageSchema) {
    throw scopeForbidden(
      "This token can read activity types and fields but not change them.",
      "Tell the user to change types and fields in the app, or use an existing type and field."
    )
  }
}

export const assertGoalsAllowed = (scope: NormalizedMcpKeyScope) => {
  if (!scope.includeGoals) {
    throw scopeForbidden("Goals are outside this token's scope.")
  }
}

export const assertDailyNotesAllowed = (scope: NormalizedMcpKeyScope) => {
  if (!scope.includeDailyNotes) {
    throw scopeForbidden("Daily notes are outside this token's scope.")
  }
}

// Every activity under rootId, with its area, however deep.
export const descendantRecords = async (ctx: McpServerContext, rootId: string) => {
  const { repos } = ctx.useCaseContext
  const found = new Map<string, Awaited<ReturnType<typeof repos.activities.children>>[number]>()
  let frontier = [rootId]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const parentId of frontier) {
      for (const child of await repos.activities.children(parentId)) {
        if (found.has(child.id) || child.id === rootId) continue
        found.set(child.id, child)
        next.push(child.id)
      }
    }
    frontier = next
  }
  return [...found.values()]
}

const OTHER_AREA_TIMER =
  "A timer is already running in another area outside this token's scope."

// Starting a timer stops whatever else runs; one in an area this token can't see is never
// stopped from here, and nothing about it is told.
export const assertNoTimerOutsideScope = async (ctx: McpServerContext) => {
  const allowed = allowedAreaSet(ctx.scope)
  if (allowed === null) return
  if (await hasTimerOutsideScope(ctx, allowed)) {
    throw new McpToolError("TIMER_RUNNING_IN_OTHER_AREA", OTHER_AREA_TIMER, {
      nextStep:
        "Tell the user a timer is currently running in another area and ask them to stop it before starting this timer.",
    })
  }
}

export const hasTimerOutsideScope = async (
  ctx: McpServerContext,
  allowed: ReadonlySet<string> | null = allowedAreaSet(ctx.scope)
) => {
  if (allowed === null) return false
  const { repos } = ctx.useCaseContext
  for (const entry of await repos.timeEntries.listOpen()) {
    const activity = await repos.activities.byId(entry.activityId)
    if (activity && !allowed.has(activity.areaId)) return true
  }
  return false
}

const topOfTree = async (ctx: McpServerContext, activityId: string) => {
  const { repos } = ctx.useCaseContext
  let row = await repos.activities.byId(activityId)
  const seen = new Set<string>()
  while (row?.parentId && !seen.has(row.id)) {
    seen.add(row.id)
    const parent = await repos.activities.byId(row.parentId)
    if (!parent) break
    row = parent
  }
  return row
}

export const activityIdsInScope = async (ctx: McpServerContext, ids: readonly string[]) => {
  if (allowedAreaSet(ctx.scope) === null) return new Set(ids)
  const rows = await ctx.useCaseContext.repos.activities.byIds(ids)
  return new Set(rows.filter((row) => isAreaAllowed(ctx.scope, row.areaId)).map((row) => row.id))
}

// The app lets one activity tree span areas, and routines, status, moves and deletes act on
// the whole tree, so an area-scoped token only changes trees that sit wholly in its areas.
export const isActivityTreeInScope = async (ctx: McpServerContext, activityId: string) => {
  if (allowedAreaSet(ctx.scope) === null) return true
  const top = await topOfTree(ctx, activityId)
  if (!top) return true
  if (!isAreaAllowed(ctx.scope, top.areaId)) return false
  return (await descendantRecords(ctx, top.id)).every((row) => isAreaAllowed(ctx.scope, row.areaId))
}

export const assertActivityTreeInScope = async (ctx: McpServerContext, activityId: string) => {
  if (!(await isActivityTreeInScope(ctx, activityId))) {
    throw scopeForbidden(
      "Part of this activity's tree is in an area outside this token's scope.",
      "Tell the user to make this change in the app, or with a token that covers every area in the tree."
    )
  }
}

// A write that reaches a whole tree is refused before anything changes when any part of the
// tree sits in an area this token can't see; returns everything under rootId.
export const assertTreeInScope = async (ctx: McpServerContext, rootId: string) => {
  await assertActivityTreeInScope(ctx, rootId)
  return descendantRecords(ctx, rootId)
}

export const isDailyNotePath = (folderId: string, byId: ReadonlyMap<string, FolderRow>) => {
  const [first, second] = pathTo(folderId, byId)
  return first?.name === "Journal" && second?.name === "Daily"
}

export type NotebookScope = {
  folders: FolderRow[]
  byId: ReadonlyMap<string, FolderRow>
  isOwnerAllowed: (ownerKey: OwnerKey) => boolean
  canSeeFolder: (folderId: string) => boolean
  canSeeDocument: (document: Pick<DocumentRow, "id" | "folderId">) => boolean
  // Whether a document with these owners, in a folder found in byId, would be in reach; for rows
  // the live indexes don't hold, like a deleted document being restored.
  canSeeWith: (
    owners: readonly OwnerKey[],
    folderId: string,
    byId?: ReadonlyMap<string, FolderRow>
  ) => boolean
  // Where new documents and folders may go: a visible plain folder, and the top of the
  // notebook only on tokens that include it. System folders are placed by the app.
  canPlaceIn: (folderId: string) => boolean
  // A folder holding anything this token can't see is never renamed, moved or deleted from
  // here: the change would reach those items too.
  hasHiddenSubtree: (folderId: string) => boolean
}

const isPlainFolder = (folderId: string, byId: ReadonlyMap<string, FolderRow>) =>
  (byId.get(folderId)?.role ?? "plain") === "plain"

// Loaded once per tool call: documents and folders have no area of their own, so their
// owners (entity folders up the tree, and attachments) decide what an area-scoped token sees.
export const loadNotebookScope = async (ctx: McpServerContext): Promise<NotebookScope> => {
  const { repos } = ctx.useCaseContext
  const scope = ctx.scope
  const folders = await repos.folders.list()
  const byId = indexFolders(folders)
  if (isAllAreas(scope)) {
    return {
      folders,
      byId,
      isOwnerAllowed: () => true,
      canSeeFolder: () => true,
      canSeeDocument: () => true,
      canSeeWith: () => true,
      canPlaceIn: (folderId) => folderId === ROOT_FOLDER_ID || isPlainFolder(folderId, byId),
      hasHiddenSubtree: () => false,
    }
  }
  const [activities, documents, attachments] = await Promise.all([
    repos.activities.list(),
    repos.documents.list(),
    repos.attachments.list(),
  ])
  const activityAreas = new Map(activities.map((row) => [row.id, row.areaId]))
  const attachedTo = new Map<string, OwnerKey[]>()
  for (const row of attachments) {
    attachedTo.set(row.documentId, [...(attachedTo.get(row.documentId) ?? []), row.ownerKey])
  }
  const isOwnerAllowed = (ownerKey: OwnerKey) => {
    const owner = parseOwnerKey(ownerKey)
    if (!owner) return false
    if (owner.kind === "area") return isAreaAllowed(scope, owner.id)
    if (owner.kind === "goal") return scope.includeGoals
    const areaId = activityAreas.get(owner.id)
    return areaId !== undefined && isAreaAllowed(scope, areaId)
  }
  // The daily-note check comes first: a daily note attached to an activity in scope is still
  // a daily note.
  const decide = (
    owners: readonly OwnerKey[],
    folderId: string,
    folderIndex: ReadonlyMap<string, FolderRow> = byId
  ) => {
    const dailyNote = isDailyNotePath(folderId, folderIndex)
    if (dailyNote && !scope.includeDailyNotes) return false
    if (owners.some(isOwnerAllowed)) return true
    if (owners.length > 0) return false
    return dailyNote ? scope.includeDailyNotes : scope.includeNotebook
  }
  const folderOwners = (folderId: string, folderIndex: ReadonlyMap<string, FolderRow> = byId) => {
    const owner = ownerOfFolder(folderId, folderIndex)
    return owner ? [owner] : []
  }
  const canSeeFolder = (folderId: string) => {
    if (folderId === ROOT_FOLDER_ID) return scope.includeNotebook
    const role = byId.get(folderId)?.role
    if (role === "areas") return scope.areaIds !== "all" && scope.areaIds.length > 0
    if (role === "goals") return scope.includeGoals
    return decide(folderOwners(folderId), folderId)
  }
  const canSeeDocument = (document: Pick<DocumentRow, "id" | "folderId">) =>
    decide(
      [...folderOwners(document.folderId), ...(attachedTo.get(document.id) ?? [])],
      document.folderId
    )
  const hasHiddenSubtree = (folderId: string) => {
    const inside = new Set(subtreeFolderIds(folderId, folders))
    if ([...inside].some((id) => !canSeeFolder(id))) return true
    return documents.some((document) => inside.has(document.folderId) && !canSeeDocument(document))
  }
  return {
    folders,
    byId,
    isOwnerAllowed,
    canSeeFolder,
    canSeeDocument,
    canSeeWith: (owners, folderId, folderIndex = byId) =>
      decide([...folderOwners(folderId, folderIndex), ...owners], folderId, folderIndex),
    canPlaceIn: (folderId) =>
      folderId === ROOT_FOLDER_ID
        ? scope.includeNotebook
        : isPlainFolder(folderId, byId) && canSeeFolder(folderId),
    hasHiddenSubtree,
  }
}

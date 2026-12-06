import type { NormalizedMcpKeyScope } from "@knight-os/auth/services"
import {
  indexFolders,
  listSubActivities,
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
  const rows = await ctx.useCaseContext.repos.activities.byIds(ids)
  return new Set(rows.filter((row) => isAreaAllowed(ctx.scope, row.areaId)).map((row) => row.id))
}

// The app lets one activity tree span areas, and routines, status, moves and deletes act on
// the whole tree, so an area-scoped token only changes trees that sit wholly in its areas.
export const isActivityTreeInScope = async (ctx: McpServerContext, activityId: string) => {
  if (allowedAreaSet(ctx.scope) === null) return true
  const top = await topOfTree(ctx, activityId)
  if (!top) return true
  const below = await listSubActivities(ctx.useCaseContext, { parentId: top.id })
  const ids = [top.id, ...below.map((row) => row.id)]
  return (await activityIdsInScope(ctx, ids)).size === ids.length
}

export const assertActivityTreeInScope = async (ctx: McpServerContext, activityId: string) => {
  if (!(await isActivityTreeInScope(ctx, activityId))) {
    throw scopeForbidden(
      "Part of this activity's tree is in an area outside this token's scope.",
      "Tell the user to make this change in the app."
    )
  }
}

const isDailyNotePath = (folderId: string, byId: ReadonlyMap<string, FolderRow>) => {
  const [first, second] = pathTo(folderId, byId)
  return first?.name === "Journal" && second?.name === "Daily"
}

export type NotebookScope = {
  folders: FolderRow[]
  byId: ReadonlyMap<string, FolderRow>
  isOwnerAllowed: (ownerKey: OwnerKey) => boolean
  canSeeFolder: (folderId: string) => boolean
  canSeeDocument: (document: Pick<DocumentRow, "id" | "folderId">) => Promise<boolean>
  // Where new documents and folders may go: the folder must be visible, and the top of the
  // notebook only on tokens that include it.
  canPlaceIn: (folderId: string) => boolean
}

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
      canSeeDocument: async () => true,
      canPlaceIn: () => true,
    }
  }
  const activityAreas = new Map(
    (await repos.activities.list()).map((row) => [row.id, row.areaId])
  )
  const isOwnerAllowed = (ownerKey: OwnerKey) => {
    const owner = parseOwnerKey(ownerKey)
    if (!owner) return false
    if (owner.kind === "area") return isAreaAllowed(scope, owner.id)
    if (owner.kind === "goal") return scope.includeGoals
    const areaId = activityAreas.get(owner.id)
    return areaId !== undefined && isAreaAllowed(scope, areaId)
  }
  const decide = (owners: readonly OwnerKey[], folderId: string) => {
    if (owners.some(isOwnerAllowed)) return true
    if (owners.length > 0) return false
    if (isDailyNotePath(folderId, byId)) return scope.includeDailyNotes
    return scope.includeNotebook
  }
  const folderOwners = (folderId: string) => {
    const owner = ownerOfFolder(folderId, byId)
    return owner ? [owner] : []
  }
  const canSeeFolder = (folderId: string) =>
    folderId === ROOT_FOLDER_ID ? scope.includeNotebook : decide(folderOwners(folderId), folderId)
  return {
    folders,
    byId,
    isOwnerAllowed,
    canSeeFolder,
    canSeeDocument: async (document) => {
      const attached = (await repos.attachments.forDocument(document.id)).map(
        (row) => row.ownerKey
      )
      return decide([...folderOwners(document.folderId), ...attached], document.folderId)
    },
    canPlaceIn: (folderId) =>
      folderId === ROOT_FOLDER_ID ? scope.includeNotebook : canSeeFolder(folderId),
  }
}

// Renaming, moving or trashing a folder carries everything under it, and the daily-note
// rule reads folder names, so it needs every folder and document below in reach.
export const assertFolderTreeInScope = async (
  ctx: McpServerContext,
  notebook: NotebookScope,
  folderId: string
) => {
  const ids = subtreeFolderIds(folderId, notebook.folders)
  const documents = await ctx.useCaseContext.repos.documents.inFolders(ids)
  const documentsSeen = await Promise.all(documents.map(notebook.canSeeDocument))
  if (ids.some((id) => !notebook.canSeeFolder(id)) || documentsSeen.includes(false)) {
    throw scopeForbidden(
      "This folder holds notes outside this token's scope.",
      "Tell the user to make this change in the app."
    )
  }
}

import {
  ownerKeyOf,
  type FileOwnerKey,
  type Owner,
} from "@knight-os/data/domain"

const workspaceKey = (workspace: string) => ["data", workspace] as const

// Every family sits under its own prefix, so a prefix only ever matches queries of one shape.
const dataKeys = {
  workspace: workspaceKey,
  areas: (workspace: string) => [...workspaceKey(workspace), "areas"] as const,
  activities: (workspace: string) =>
    [...workspaceKey(workspace), "activities"] as const,
  activityLists: (workspace: string) =>
    [...dataKeys.activities(workspace), "list"] as const,
  activityList: (workspace: string, areaId?: string) =>
    [...dataKeys.activityLists(workspace), areaId ?? "all"] as const,
  activityDetails: (workspace: string) =>
    [...dataKeys.activities(workspace), "detail"] as const,
  activityDetail: (workspace: string, id: string) =>
    [...dataKeys.activityDetails(workspace), id] as const,
  activitySummaries: (workspace: string) =>
    [...dataKeys.activities(workspace), "summary"] as const,
  activitySummary: (workspace: string, id: string) =>
    [...dataKeys.activitySummaries(workspace), id] as const,
  subActivityLists: (workspace: string) =>
    [...dataKeys.activities(workspace), "children"] as const,
  subActivities: (workspace: string, parentId: string) =>
    [...dataKeys.subActivityLists(workspace), parentId] as const,
  parentCandidates: (workspace: string, id: string) =>
    [...dataKeys.activities(workspace), "parent-candidates", id] as const,
  routines: (workspace: string) =>
    [...workspaceKey(workspace), "routines"] as const,
  routineStates: (workspace: string) =>
    [...dataKeys.routines(workspace), "state"] as const,
  routineState: (workspace: string, activityId: string) =>
    [...dataKeys.routineStates(workspace), activityId] as const,
  activeRoutine: (workspace: string) =>
    [...dataKeys.routines(workspace), "active"] as const,
  types: (workspace: string) => [...workspaceKey(workspace), "types"] as const,
  typeList: (workspace: string) =>
    [...dataKeys.types(workspace), "list"] as const,
  typeDetails: (workspace: string) =>
    [...dataKeys.types(workspace), "detail"] as const,
  typeDetail: (workspace: string, id: string) =>
    [...dataKeys.typeDetails(workspace), id] as const,
  fields: (workspace: string) =>
    [...workspaceKey(workspace), "fields"] as const,
  fieldLibrary: (workspace: string) =>
    [...dataKeys.fields(workspace), "library"] as const,
  fieldUsageList: (workspace: string) =>
    [...dataKeys.fields(workspace), "usage-list"] as const,
  fieldDetails: (workspace: string) =>
    [...dataKeys.fields(workspace), "detail"] as const,
  fieldDetail: (workspace: string, id: string) =>
    [...dataKeys.fieldDetails(workspace), id] as const,
  optionValueCount: (workspace: string, fieldId: string, optionId: string) =>
    [...dataKeys.fields(workspace), "option-count", fieldId, optionId] as const,
  goals: (workspace: string) => [...workspaceKey(workspace), "goals"] as const,
  goalList: (workspace: string) =>
    [...dataKeys.goals(workspace), "list"] as const,
  goalDetails: (workspace: string) =>
    [...dataKeys.goals(workspace), "detail"] as const,
  goalDetail: (workspace: string, id: string) =>
    [...dataKeys.goalDetails(workspace), id] as const,
  documents: (workspace: string) =>
    [...workspaceKey(workspace), "documents"] as const,
  documentList: (workspace: string) =>
    [...dataKeys.documents(workspace), "list"] as const,
  documentDetails: (workspace: string) =>
    [...dataKeys.documents(workspace), "detail"] as const,
  documentDetail: (workspace: string, id: string) =>
    [...dataKeys.documentDetails(workspace), id] as const,
  notebook: (workspace: string) =>
    [...workspaceKey(workspace), "notebook"] as const,
  notebookTree: (workspace: string) =>
    [...dataKeys.notebook(workspace), "tree"] as const,
  folders: (workspace: string) =>
    [...dataKeys.notebook(workspace), "folder"] as const,
  folder: (workspace: string, folderId: string) =>
    [...dataKeys.folders(workspace), folderId] as const,
  documentInfos: (workspace: string) =>
    [...dataKeys.notebook(workspace), "details"] as const,
  documentInfo: (workspace: string, documentId: string) =>
    [...dataKeys.documentInfos(workspace), documentId] as const,
  owners: (workspace: string) =>
    [...dataKeys.notebook(workspace), "owners"] as const,
  entityDocumentLists: (workspace: string) =>
    [...dataKeys.notebook(workspace), "entity"] as const,
  entityDocuments: (workspace: string, owner: Owner) =>
    [...dataKeys.entityDocumentLists(workspace), ownerKeyOf(owner)] as const,
  files: (workspace: string) => [...workspaceKey(workspace), "files"] as const,
  fileDetails: (workspace: string) =>
    [...dataKeys.files(workspace), "detail"] as const,
  fileDetail: (workspace: string, id: string) =>
    [...dataKeys.fileDetails(workspace), id] as const,
  fileBatches: (workspace: string) =>
    [...dataKeys.files(workspace), "batch"] as const,
  fileBatch: (workspace: string, ids: readonly string[]) =>
    [...dataKeys.fileBatches(workspace), [...ids].sort().join(",")] as const,
  fileOwnerLists: (workspace: string) =>
    [...dataKeys.files(workspace), "owner"] as const,
  fileOwnerList: (workspace: string, ownerKey: FileOwnerKey) =>
    [...dataKeys.fileOwnerLists(workspace), ownerKey] as const,
  mediaSession: () => ["files", "media-session"] as const,
}

export { dataKeys }

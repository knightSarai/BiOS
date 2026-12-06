import type { DataDb } from "../db/types"
import { createActivitiesRepo } from "./activities"
import { createActivityFieldValuesRepo } from "./activity-field-values"
import { createActivityTypeFieldsRepo } from "./activity-type-fields"
import { createActivityFieldsRepo, createActivityTypesRepo } from "./activity-types"
import { createAreasRepo } from "./areas"
import { createAttachmentsRepo } from "./attachments"
import { createContentUpdatesRepo } from "./content-updates"
import { createDeletionsRepo } from "./deletions"
import { createDocumentsRepo } from "./documents"
import { createFileLinksRepo } from "./file-links"
import { createFileRefsRepo } from "./file-refs"
import { createFilesRepo } from "./files"
import { createFoldersRepo } from "./folders"
import { createGoalsRepo } from "./goals"
import { createMentionsRepo } from "./mentions"
import { createRoutineRunsRepo } from "./routine-runs"
import { createTimeEntriesRepo } from "./time-entries"

export const makeRepos = (db: DataDb, workspaceId: string) => ({
  areas: createAreasRepo(db, workspaceId),
  goals: createGoalsRepo(db, workspaceId),
  activities: createActivitiesRepo(db, workspaceId),
  activityTypes: createActivityTypesRepo(db, workspaceId),
  activityFields: createActivityFieldsRepo(db, workspaceId),
  activityTypeFields: createActivityTypeFieldsRepo(db, workspaceId),
  activityFieldValues: createActivityFieldValuesRepo(db, workspaceId),
  contentUpdates: createContentUpdatesRepo(db, workspaceId),
  deletions: createDeletionsRepo(db, workspaceId),
  timeEntries: createTimeEntriesRepo(db, workspaceId),
  routineRuns: createRoutineRunsRepo(db, workspaceId),
  folders: createFoldersRepo(db, workspaceId),
  documents: createDocumentsRepo(db, workspaceId),
  attachments: createAttachmentsRepo(db, workspaceId),
  mentions: createMentionsRepo(db, workspaceId),
  files: createFilesRepo(db, workspaceId),
  fileLinks: createFileLinksRepo(db, workspaceId),
  fileRefs: createFileRefsRepo(db, workspaceId),
})

export type Repos = ReturnType<typeof makeRepos>

export type {
  ActivitiesRepo,
  ActivityChanges,
  DerivedChanges,
  NewActivityRow,
} from "./activities"
export { isLiveActivity } from "./activities"
export type { ActivityFieldValuesRepo, NewActivityFieldValue } from "./activity-field-values"
export type { ActivityTypeFieldsRepo, NewActivityTypeField } from "./activity-type-fields"
export type {
  ActivityFieldChanges,
  ActivityFieldsRepo,
  ActivityTypeChanges,
  ActivityTypesRepo,
} from "./activity-types"
export type { AreaChanges, AreasRepo } from "./areas"
export type { AttachmentsRepo } from "./attachments"
export type { ContentUpdatesRepo, NewContentUpdate } from "./content-updates"
export type { DeletionsRepo } from "./deletions"
export type { DocumentChanges, DocumentDerivedChanges, DocumentsRepo } from "./documents"
export { isLiveDocument } from "./documents"
export type { FileLinksRepo, LinkedFile } from "./file-links"
export type { FileRefsRepo, FileRefTarget } from "./file-refs"
export type { FileReadyChanges, FilesRepo } from "./files"
export { isLiveFile, isLiveFileLinkOwner, isLiveFileRefSource } from "./files"
export type { FolderChanges, FoldersRepo } from "./folders"
export { isLiveFolder } from "./folders"
export type { GoalChanges, GoalsRepo } from "./goals"
export type { MentionsRepo, MentionTarget } from "./mentions"
export type { RoutineRunsRepo } from "./routine-runs"
export type { NewTimeEntryRow, TimeEntriesRepo, TimeEntryChanges } from "./time-entries"
export { toTimeEntryRow } from "./time-entries"

import type { InferInsertModel, InferSelectModel } from "drizzle-orm"
import { deletions } from "./deletions"
import { schemaVersion } from "./schema-version"

export * from "./helpers"
export {
  activities,
  activityOriginSchema,
  GENERATED_KINDS,
  generatedKindSchema,
  type ActivityOrigin,
  type ActivityRecord,
  type ActivityRow,
  type GeneratedKind,
  type NewActivityRecord,
} from "./activities"
export {
  activityFields,
  activityFieldValueId,
  activityFieldValues,
  activityTypeFieldId,
  activityTypeFields,
  activityTypes,
  type ActivityFieldRow,
  type ActivityFieldValueRow,
  type ActivityTypeFieldRow,
  type ActivityTypeRow,
  type NewActivityFieldRow,
  type NewActivityFieldValueRow,
  type NewActivityTypeFieldRow,
  type NewActivityTypeRow,
} from "./activity-types"
export { areas, type AreaRow, type NewAreaRow } from "./areas"
export {
  CONTENT_OWNER_KINDS,
  contentUpdates,
  type ContentOwner,
  type ContentOwnerKind,
  type ContentUpdateRow,
  type NewContentUpdateRow,
} from "./content-updates"
export { deletions } from "./deletions"
export {
  fileLinks,
  fileRefs,
  files,
  type FileLinkRow,
  type FileRefRow,
  type FileRow,
  type NewFileLinkRow,
  type NewFileRefRow,
  type NewFileRow,
} from "./files"
export { goals, type GoalRow, type NewGoalRow } from "./goals"
export {
  AREAS_FOLDER_ID,
  areaActivitiesFolderId,
  attachmentId,
  attachments,
  documents,
  folders,
  GOALS_FOLDER_ID,
  mentionId,
  mentions,
  ownerFolderId,
  type AttachmentRow,
  type DocumentRow,
  type FolderRow,
  type MentionRow,
  type MentionSourceKey,
  type MentionTargetKey,
  type NewAttachmentRow,
  type NewDocumentRow,
  type NewFolderRow,
  type NewMentionRow,
} from "./notebook"
export { routineRuns, type NewRoutineRunRow, type RoutineRunRow } from "./routine-runs"
export { schemaVersion } from "./schema-version"
export {
  effectiveEndOf,
  RECONCILE_BY_VALUES,
  RECORDINGS,
  STARTED_BY_VALUES,
  TIME_ENTRY_SOURCES,
  timeEntries,
  type NewTimeEntryRecord,
  type ReconcileBy,
  type Recording,
  type StartedBy,
  type TimeEntryRecord,
  type TimeEntryRow,
  type TimeEntrySource,
} from "./time-entries"

export type Deletion = InferSelectModel<typeof deletions>
export type NewDeletion = InferInsertModel<typeof deletions>
export type SchemaVersion = InferSelectModel<typeof schemaVersion>
export type NewSchemaVersion = InferInsertModel<typeof schemaVersion>

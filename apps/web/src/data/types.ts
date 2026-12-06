import type { DataRouter } from "@knight-os/data/router"
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server"

type DataInputs = inferRouterInputs<DataRouter>
type DataOutputs = inferRouterOutputs<DataRouter>

type NewActivity = DataInputs["activities"]["createMany"]["activities"][number]
type SeriesHolder = DataInputs["activities"]["addSeries"]["holder"]
type LoggedSession = DataInputs["activities"]["logTime"]["sessions"][number]
type LoggedSpan = NonNullable<
  DataInputs["activities"]["addSeries"]["logged"]
>[number]
type CreatedActivity = DataOutputs["activities"]["createMany"][number]

type ActivitySummary = NonNullable<DataOutputs["activities"]["summary"]>
type RoutineState = DataOutputs["routines"]["state"]
type RoutineSession = DataOutputs["routines"]["act"]

type DocumentMove = DataInputs["documents"]["undoMove"]["move"]
type FolderMove = DataInputs["folders"]["undoMove"]["move"]
type NotebookTree = DataOutputs["notebook"]["tree"]
type EntityDocuments = DataOutputs["notebook"]["entityDocuments"]
type DocumentSummary = EntityDocuments["inFolder"][number]
type DocumentDetails = DataOutputs["notebook"]["documentDetails"]
type OwnerSummary = DataOutputs["notebook"]["owners"][number]

type FileDetail = NonNullable<DataOutputs["files"]["get"]>
type OwnerFiles = DataOutputs["files"]["forOwner"]

export type {
  ActivitySummary,
  CreatedActivity,
  DataInputs,
  DataOutputs,
  DocumentDetails,
  DocumentMove,
  DocumentSummary,
  EntityDocuments,
  FileDetail,
  FolderMove,
  LoggedSession,
  LoggedSpan,
  NewActivity,
  NotebookTree,
  OwnerFiles,
  OwnerSummary,
  RoutineSession,
  RoutineState,
  SeriesHolder,
}

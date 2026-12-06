import { desc } from "drizzle-orm"
import { schemaVersion } from "../schema/schema-version"
import { activitiesRouter } from "./activities"
import { activityFieldsRouter } from "./activity-fields"
import { activityTypesRouter } from "./activity-types"
import { areasRouter } from "./areas"
import { contentRouter } from "./content"
import { documentsRouter } from "./documents"
import { filesRouter } from "./files"
import { foldersRouter } from "./folders"
import { goalsRouter } from "./goals"
import { createCallerFactory, createDataRouter } from "./init"
import { notebookRouter } from "./notebook"
import { workspaceProcedure } from "./procedures"
import { routinesRouter } from "./routines"
import { timeEntriesRouter } from "./time-entries"

export const dataRouter = createDataRouter({
  activities: activitiesRouter,
  activityFields: activityFieldsRouter,
  activityTypes: activityTypesRouter,
  areas: areasRouter,
  content: contentRouter,
  documents: documentsRouter,
  files: filesRouter,
  folders: foldersRouter,
  goals: goalsRouter,
  notebook: notebookRouter,
  routines: routinesRouter,
  timeEntries: timeEntriesRouter,
  ping: workspaceProcedure.query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({ version: schemaVersion.version })
      .from(schemaVersion)
      .orderBy(desc(schemaVersion.version))
      .limit(1)

    return {
      ok: true as const,
      workspaceId: ctx.workspace.id,
      schemaVersion: row?.version ?? null,
    }
  }),
})

export type DataRouter = typeof dataRouter

export const createDataCaller = createCallerFactory(dataRouter)

export type { DataContext, ResolvedWorkspace } from "./context"
export { contentOwnerSchema } from "./content"
export { dailyNoteFormatSchema, documentMoveSchema, folderMoveSchema } from "./notebook-schemas"
export { baseProcedure, createCallerFactory, createDataRouter } from "./init"
export { translateError } from "./error-translator"
export { workspaceInputSchema, workspaceProcedure } from "./procedures"

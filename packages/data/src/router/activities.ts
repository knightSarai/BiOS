import { z } from "zod"
import { fieldValueSchema } from "../domain/fields"
import { activityStatusSchema } from "../domain/status"
import { timerConfigSchema, TIMER_SOUNDS } from "../domain/timer"
import { activityOriginSchema, generatedKindSchema } from "../schema/activities"
import {
  addSeries,
  changeActivityType,
  createActivities,
  deleteActivity,
  duplicateActivity,
  getActivity,
  getActivityDetail,
  getActivitySummary,
  getOpenCountsByArea,
  listActivities,
  logActivityTime,
  listParentCandidates,
  listSubActivities,
  moveActivityToArea,
  moveAllActivitiesToArea,
  renameActivity,
  restoreActivity,
  setActivityDueDate,
  setActivityFieldValue,
  setActivityGoal,
  setActivityParent,
  setActivitySound,
  setActivityStatus,
  setActivityTimer,
  toggleActivityDone,
} from "../use-cases/activities"
import { MAX_CONTENT_UPDATE_BYTES } from "./content"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"
import { loggedSessionSchema, loggedSpanSchema } from "./time-entries"

const MAX_ACTIVITIES_PER_CREATE = 500
// One request's bodies together, so a full batch of maximum-size bodies can't swamp a write.
export const MAX_BULK_CONTENT_BYTES = 10 * 1024 * 1024

const totalContentLength = (items: ReadonlyArray<{ content?: string | undefined }>) =>
  items.reduce((total, item) => total + (item.content?.length ?? 0), 0)

const bulkContentMessage = `Bodies in one request may total at most ${MAX_BULK_CONTENT_BYTES} bytes`

const id = z.string().min(1)
const idInput = z.object({ id })

const holderShape = {
  id: id.optional(),
  areaId: id,
  goalId: id.nullable().optional(),
  typeId: id.nullable().optional(),
  fields: z.record(z.string(), fieldValueSchema.nullable()).optional(),
  dueDate: z.string().nullable().optional(),
  title: z.string(),
  notes: z.string().optional(),
  content: z.string().max(MAX_CONTENT_UPDATE_BYTES).optional(),
  status: activityStatusSchema,
  origin: activityOriginSchema.nullable().optional(),
  timer: timerConfigSchema.nullable().optional(),
}

const newActivity = z.object({
  ...holderShape,
  parentId: id.nullable().optional(),
  generated: generatedKindSchema.nullable().optional(),
  series: z.boolean().optional(),
})

export const activitiesRouter = createDataRouter({
  list: workspaceProcedure
    .input(z.object({ areaId: id.optional() }))
    .query(({ ctx, input }) => listActivities(ctx.useCaseContext, { areaId: input.areaId })),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getActivity(ctx.useCaseContext, { id: input.id })),

  detail: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getActivityDetail(ctx.useCaseContext, { id: input.id })),

  summary: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getActivitySummary(ctx.useCaseContext, { id: input.id })),

  subActivities: workspaceProcedure
    .input(z.object({ parentId: id }))
    .query(({ ctx, input }) =>
      listSubActivities(ctx.useCaseContext, { parentId: input.parentId })
    ),

  parentCandidates: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => listParentCandidates(ctx.useCaseContext, { id: input.id })),

  openCountsByArea: workspaceProcedure.query(({ ctx }) =>
    getOpenCountsByArea(ctx.useCaseContext)
  ),

  createMany: workspaceProcedure
    .input(
      z
        .object({
          activities: z.array(newActivity).min(1).max(MAX_ACTIVITIES_PER_CREATE),
          logged: z.array(loggedSessionSchema).optional(),
        })
        .refine(
          (input) => totalContentLength(input.activities) <= MAX_BULK_CONTENT_BYTES,
          bulkContentMessage
        )
    )
    .mutation(({ ctx, input }) =>
      createActivities(ctx.useCaseContext, { activities: input.activities, logged: input.logged })
    ),

  addSeries: workspaceProcedure
    .input(
      z
        .object({
          parentId: id,
          holder: z.object(holderShape),
          repeats: z
            .array(newActivity.omit({ parentId: true }))
            .min(1)
            .max(MAX_ACTIVITIES_PER_CREATE),
          logged: z.array(loggedSpanSchema).optional(),
        })
        .refine(
          (input) =>
            totalContentLength([input.holder, ...input.repeats]) <= MAX_BULK_CONTENT_BYTES,
          bulkContentMessage
        )
    )
    .mutation(({ ctx, input }) =>
      addSeries(ctx.useCaseContext, {
        parentId: input.parentId,
        holder: input.holder,
        repeats: input.repeats,
        logged: input.logged,
      })
    ),

  logTime: workspaceProcedure
    .input(z.object({ sessions: z.array(loggedSessionSchema).min(1) }))
    .mutation(({ ctx, input }) =>
      logActivityTime(ctx.useCaseContext, { sessions: input.sessions })
    ),

  setStatus: workspaceProcedure
    .input(z.object({ id, status: activityStatusSchema, recordTime: z.boolean().optional() }))
    .mutation(({ ctx, input }) =>
      setActivityStatus(ctx.useCaseContext, {
        id: input.id,
        status: input.status,
        recordTime: input.recordTime,
      })
    ),

  toggleDone: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => toggleActivityDone(ctx.useCaseContext, { id: input.id })),

  setParent: workspaceProcedure
    .input(z.object({ id, parentId: id.nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityParent(ctx.useCaseContext, { id: input.id, parentId: input.parentId })
    ),

  moveToArea: workspaceProcedure
    .input(z.object({ id, areaId: id }))
    .mutation(({ ctx, input }) =>
      moveActivityToArea(ctx.useCaseContext, { id: input.id, areaId: input.areaId })
    ),

  moveAllToArea: workspaceProcedure
    .input(z.object({ fromAreaId: id, toAreaId: id }))
    .mutation(({ ctx, input }) =>
      moveAllActivitiesToArea(ctx.useCaseContext, {
        fromAreaId: input.fromAreaId,
        toAreaId: input.toAreaId,
      })
    ),

  setGoal: workspaceProcedure
    .input(z.object({ id, goalId: id.nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityGoal(ctx.useCaseContext, { id: input.id, goalId: input.goalId })
    ),

  setDueDate: workspaceProcedure
    .input(z.object({ id, dueDate: z.string().nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityDueDate(ctx.useCaseContext, { id: input.id, dueDate: input.dueDate })
    ),

  setFieldValue: workspaceProcedure
    .input(z.object({ id, fieldId: id, value: fieldValueSchema.nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityFieldValue(ctx.useCaseContext, {
        id: input.id,
        fieldId: input.fieldId,
        value: input.value,
      })
    ),

  changeType: workspaceProcedure
    .input(z.object({ id, typeId: id.nullable() }))
    .mutation(({ ctx, input }) =>
      changeActivityType(ctx.useCaseContext, { id: input.id, typeId: input.typeId })
    ),

  setTimer: workspaceProcedure
    .input(z.object({ id, timer: timerConfigSchema.nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityTimer(ctx.useCaseContext, { id: input.id, timer: input.timer })
    ),

  setSound: workspaceProcedure
    .input(z.object({ id, sound: z.enum(TIMER_SOUNDS) }))
    .mutation(({ ctx, input }) =>
      setActivitySound(ctx.useCaseContext, { id: input.id, sound: input.sound })
    ),

  rename: workspaceProcedure
    .input(z.object({ id, title: z.string() }))
    .mutation(({ ctx, input }) =>
      renameActivity(ctx.useCaseContext, { id: input.id, title: input.title })
    ),

  delete: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => deleteActivity(ctx.useCaseContext, { id: input.id })),

  restore: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => restoreActivity(ctx.useCaseContext, { id: input.id })),

  duplicate: workspaceProcedure
    .input(z.object({ id, copyIds: z.record(z.string(), id).optional() }))
    .mutation(({ ctx, input }) =>
      duplicateActivity(ctx.useCaseContext, { id: input.id, copyIds: input.copyIds })
    ),
})

import { z } from "zod"
import { statusNamesSchema } from "../domain/activity-types"
import { colorSchema } from "../domain/areas"
import { activityStatusSchema } from "../domain/status"
import { timerConfigSchema } from "../domain/timer"
import {
  createActivityType,
  deleteActivityType,
  getActivityType,
  getActivityTypeCount,
  getActivityTypeDetail,
  getTypeFields,
  listActivityTypes,
  listTypeFieldLinks,
  renameActivityTypeStatus,
  setActivityTypeParent,
  updateActivityType,
} from "../use-cases/activity-types"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const typeId = z.string().min(1)
const idInput = z.object({ id: typeId })

export const activityTypesRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listActivityTypes(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getActivityType(ctx.useCaseContext, { id: input.id })),

  detail: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getActivityTypeDetail(ctx.useCaseContext, { id: input.id })),

  activityCount: workspaceProcedure
    .input(z.object({ typeId }))
    .query(({ ctx, input }) => getActivityTypeCount(ctx.useCaseContext, { typeId: input.typeId })),

  fields: workspaceProcedure
    .input(z.object({ typeId }))
    .query(({ ctx, input }) => getTypeFields(ctx.useCaseContext, { typeId: input.typeId })),

  fieldLinks: workspaceProcedure.query(({ ctx }) => listTypeFieldLinks(ctx.useCaseContext)),

  create: workspaceProcedure
    .input(
      z.object({
        id: typeId.optional(),
        name: z.string(),
        color: colorSchema,
        parentId: typeId.nullable().optional(),
        icon: z.string().nullable().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      createActivityType(ctx.useCaseContext, {
        id: input.id,
        name: input.name,
        color: input.color,
        parentId: input.parentId,
        icon: input.icon,
      })
    ),

  update: workspaceProcedure
    .input(
      z.object({
        id: typeId,
        name: z.string().optional(),
        color: colorSchema.optional(),
        icon: z.string().nullable().optional(),
        statusNames: statusNamesSchema.optional(),
        timer: timerConfigSchema.nullable().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      updateActivityType(ctx.useCaseContext, {
        id: input.id,
        name: input.name,
        color: input.color,
        icon: input.icon,
        statusNames: input.statusNames,
        timer: input.timer,
      })
    ),

  setParent: workspaceProcedure
    .input(z.object({ id: typeId, parentId: typeId.nullable() }))
    .mutation(({ ctx, input }) =>
      setActivityTypeParent(ctx.useCaseContext, { id: input.id, parentId: input.parentId })
    ),

  renameStatus: workspaceProcedure
    .input(z.object({ id: typeId, status: activityStatusSchema, name: z.string() }))
    .mutation(({ ctx, input }) =>
      renameActivityTypeStatus(ctx.useCaseContext, {
        id: input.id,
        status: input.status,
        name: input.name,
      })
    ),

  delete: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => deleteActivityType(ctx.useCaseContext, { id: input.id })),
})

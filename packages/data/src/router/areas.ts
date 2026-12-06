import { z } from "zod"
import { colorSchema } from "../domain/areas"
import { deleteArea } from "../use-cases/area-deletion"
import {
  createArea,
  ensureDefaultArea,
  getArea,
  listAreas,
  updateArea,
} from "../use-cases/areas"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const idInput = z.object({ id: z.string().min(1) })

export const areasRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listAreas(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getArea(ctx.useCaseContext, { id: input.id })),

  ensureDefault: workspaceProcedure
    .input(z.object({ workspaceName: z.string() }))
    .mutation(({ ctx, input }) =>
      ensureDefaultArea(ctx.useCaseContext, { workspaceName: input.workspaceName })
    ),

  create: workspaceProcedure
    .input(
      z.object({
        id: z.string().min(1).optional(),
        name: z.string(),
        key: z.string(),
        color: colorSchema,
      })
    )
    .mutation(({ ctx, input }) =>
      createArea(ctx.useCaseContext, {
        id: input.id,
        name: input.name,
        key: input.key,
        color: input.color,
      })
    ),

  update: workspaceProcedure
    .input(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        color: colorSchema.optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      updateArea(ctx.useCaseContext, {
        id: input.id,
        name: input.name,
        color: input.color,
      })
    ),

  delete: workspaceProcedure
    .input(z.object({ id: z.string().min(1), intoAreaId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      deleteArea(ctx.useCaseContext, { id: input.id, intoAreaId: input.intoAreaId })
    ),
})

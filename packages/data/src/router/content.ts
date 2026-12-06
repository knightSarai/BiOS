import { z } from "zod"
import { CONTENT_OWNER_KINDS } from "../schema/content-updates"
import { appendContent, diffContent, loadContent } from "../use-cases/content"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

export const contentOwnerSchema = z.object({
  kind: z.enum(CONTENT_OWNER_KINDS),
  id: z.string().min(1),
})

export const contentRouter = createDataRouter({
  load: workspaceProcedure
    .input(z.object({ owner: contentOwnerSchema, head: z.string().optional() }))
    .query(({ ctx, input }) =>
      loadContent(ctx.useCaseContext, { owner: input.owner, head: input.head })
    ),

  diff: workspaceProcedure
    .input(
      z.object({
        owner: contentOwnerSchema,
        stateVector: z.string().max(1024 * 1024),
        head: z.string().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      diffContent(ctx.useCaseContext, {
        owner: input.owner,
        stateVector: input.stateVector,
        head: input.head,
      })
    ),

  append: workspaceProcedure
    .input(
      z.object({
        id: z.string().min(1),
        owner: contentOwnerSchema,
        update: z.string().max(5 * 1024 * 1024),
      })
    )
    .mutation(({ ctx, input }) =>
      appendContent(ctx.useCaseContext, {
        id: input.id,
        owner: input.owner,
        update: input.update,
      })
    ),
})

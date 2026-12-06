import { z } from "zod"
import { CONTENT_OWNER_KINDS } from "../schema/content-updates"
import { appendContent, diffContent, loadContent } from "../use-cases/content"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

// Base64 of one Yjs update; a drafted activity body carries the same cap.
export const MAX_CONTENT_UPDATE_BYTES = 5 * 1024 * 1024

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
        update: z.string().max(MAX_CONTENT_UPDATE_BYTES),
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

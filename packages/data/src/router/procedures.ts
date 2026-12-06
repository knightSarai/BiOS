import { z } from "zod"
import { createUseCaseContext } from "../use-cases/context"
import { baseProcedure } from "./init"

export const workspaceInputSchema = z.object({
  workspace: z.string().trim().min(1),
})

export const workspaceProcedure = baseProcedure
  .input(workspaceInputSchema)
  .use(async ({ ctx, input, next }) => {
    const workspace = await ctx.resolveWorkspace(input.workspace)

    return next({
      ctx: {
        workspace: { id: workspace.id, slug: workspace.slug },
        db: workspace.db,
        withTransaction: workspace.withTransaction,
        useCaseContext: createUseCaseContext({
          workspaceId: workspace.id,
          db: workspace.db,
          withTransaction: workspace.withTransaction,
        }),
      },
    })
  })

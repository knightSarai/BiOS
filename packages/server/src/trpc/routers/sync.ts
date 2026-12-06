import { createTRPCRouter } from "#trpc/init"
import { workspaceProcedure } from "#trpc/procedures"

export const syncRouter = createTRPCRouter({
  // A mutation, so a minted token never lands in a GET cache.
  credentials: workspaceProcedure.mutation(({ ctx }) =>
    ctx.workspaceRegistry.mintSyncCredentials(ctx.workspace.id)
  ),
})

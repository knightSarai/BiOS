import { hasMemberRole } from "@knight-os/auth/permissions"
import { ForbiddenError } from "@knight-os/core/errors"
import { createTRPCRouter } from "#trpc/init"
import { workspaceProcedure } from "#trpc/procedures"

export const syncRouter = createTRPCRouter({
  // A mutation, so a minted token never lands in a GET cache.
  credentials: workspaceProcedure.mutation(async ({ ctx }) => {
    if (
      !hasMemberRole(ctx.memberRole, "owner") &&
      !hasMemberRole(ctx.memberRole, "admin")
    ) {
      throw new ForbiddenError("Only workspace admins can request sync credentials")
    }
    const credentials = await ctx.workspaceRegistry.mintSyncCredentials(
      ctx.workspace.id
    )
    ctx.logger.info(
      { userId: ctx.user.id, workspaceId: ctx.workspace.id },
      "Workspace sync credentials minted"
    )
    return credentials
  }),
})

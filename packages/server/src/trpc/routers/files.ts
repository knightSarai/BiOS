import { z } from "zod"
import {
  getWorkspaceBySlug,
  getWorkspaceMembership,
  listWorkspacesWithOwners,
} from "@knight-os/auth/data-access"
import { fileOwnerSchema } from "@knight-os/data"
import {
  DEFAULT_MEDIA_TOKEN_TTL_SECONDS,
  finalizeUpload,
  MAX_IMAGE_DIMENSION,
  MAX_THUMBHASH_LENGTH,
  mintMediaTokenForUser,
  prepareUpload,
  runWorkspaceFileGc,
} from "#services"
import { createTRPCRouter } from "#trpc/init"
import {
  adminProcedure,
  protectedProcedure,
  WorkspaceNotFoundError,
  workspaceProcedure,
} from "#trpc/procedures"

const dimension = z.number().int().min(1).max(MAX_IMAGE_DIMENSION)

export const filesRouter = createTRPCRouter({
  prepareUpload: workspaceProcedure
    .input(
      z.object({
        id: z.string().trim().min(1).optional(),
        filename: z.string().min(1).max(1000),
        mimeType: z.string().max(255),
        sizeBytes: z.number().int().positive(),
      })
    )
    .mutation(async ({ ctx, input }) =>
      prepareUpload(
        { registry: ctx.workspaceRegistry, blobStore: ctx.blobStore },
        {
          workspaceId: ctx.workspace.id,
          userId: ctx.user.id,
          ...(input.id !== undefined && { id: input.id }),
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
        }
      )
    ),

  finalizeUpload: workspaceProcedure
    .input(
      z.object({
        fileId: z.string().min(1),
        width: dimension.optional(),
        height: dimension.optional(),
        thumbhash: z.string().min(1).max(MAX_THUMBHASH_LENGTH).optional(),
        attachToOwner: fileOwnerSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) =>
      finalizeUpload(
        { registry: ctx.workspaceRegistry, blobStore: ctx.blobStore },
        {
          workspaceId: ctx.workspace.id,
          fileId: input.fileId,
          ...(input.width !== undefined && { width: input.width }),
          ...(input.height !== undefined && { height: input.height }),
          ...(input.thumbhash !== undefined && { thumbhash: input.thumbhash }),
          ...(input.attachToOwner !== undefined && { attachToOwner: input.attachToOwner }),
        }
      )
    ),

  // A mutation, so a minted token never lands in a GET cache.
  mintMediaToken: protectedProcedure
    .input(
      z
        .object({
          workspace: z.string().trim().min(1).optional(),
          fileId: z.string().min(1).optional(),
          ttlSeconds: z.number().int().min(1).max(DEFAULT_MEDIA_TOKEN_TTL_SECONDS).optional(),
        })
        .optional()
    )
    .mutation(async ({ ctx, input }) => {
      const workspaceId =
        input?.workspace === undefined
          ? undefined
          : (await getWorkspaceMembership(ctx.user.id, input.workspace))?.workspace.id
      if (input?.workspace !== undefined && workspaceId === undefined) {
        throw new WorkspaceNotFoundError()
      }
      return mintMediaTokenForUser(
        {},
        {
          userId: ctx.user.id,
          ...(workspaceId !== undefined && { workspaceId }),
          ...(input?.fileId !== undefined && { fileId: input.fileId }),
          ...(input?.ttlSeconds !== undefined && { ttlSeconds: input.ttlSeconds }),
        }
      )
    }),

  runGc: adminProcedure
    .input(z.object({ workspace: z.string().trim().min(1).optional() }).optional())
    .mutation(async ({ ctx, input }) => {
      const deps = { registry: ctx.workspaceRegistry, blobStore: ctx.blobStore }
      if (input?.workspace !== undefined) {
        const workspace = await getWorkspaceBySlug(input.workspace)
        if (!workspace) throw new WorkspaceNotFoundError()
        return [await runWorkspaceFileGc(deps, { workspaceId: workspace.id })]
      }

      const results = []
      for (const workspace of await listWorkspacesWithOwners()) {
        try {
          results.push(await runWorkspaceFileGc(deps, { workspaceId: workspace.id }))
        } catch (error) {
          ctx.logger.warn({ workspaceId: workspace.id, err: error }, "Workspace file GC failed")
          results.push({
            workspaceId: workspace.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return results
    }),
})

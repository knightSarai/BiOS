import { z } from "zod"
import { fileOwnerKeySchema } from "../domain/files"
import {
  attachFile,
  detachFile,
  getFile,
  getFilesByIds,
  listFilesForOwner,
  reorderOwnerFiles,
  restoreFile,
  softDeleteFile,
} from "../use-cases/files"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const fileId = z.string().min(1)
const idInput = z.object({ id: fileId })
const linkInput = z.object({ fileId, ownerKey: fileOwnerKeySchema })

export const filesRouter = createDataRouter({
  get: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getFile(ctx.useCaseContext, { id: input.id })),

  byIds: workspaceProcedure
    .input(z.object({ ids: z.array(fileId).max(500) }))
    .query(({ ctx, input }) => getFilesByIds(ctx.useCaseContext, { ids: input.ids })),

  forOwner: workspaceProcedure
    .input(z.object({ ownerKey: fileOwnerKeySchema }))
    .query(({ ctx, input }) =>
      listFilesForOwner(ctx.useCaseContext, { ownerKey: input.ownerKey })
    ),

  attach: workspaceProcedure
    .input(linkInput)
    .mutation(({ ctx, input }) =>
      attachFile(ctx.useCaseContext, { fileId: input.fileId, ownerKey: input.ownerKey })
    ),

  detach: workspaceProcedure
    .input(linkInput)
    .mutation(({ ctx, input }) =>
      detachFile(ctx.useCaseContext, { fileId: input.fileId, ownerKey: input.ownerKey })
    ),

  reorderForOwner: workspaceProcedure
    .input(z.object({ ownerKey: fileOwnerKeySchema, fileIds: z.array(fileId).max(500) }))
    .mutation(({ ctx, input }) =>
      reorderOwnerFiles(ctx.useCaseContext, {
        ownerKey: input.ownerKey,
        fileIds: input.fileIds,
      })
    ),

  delete: workspaceProcedure
    .input(idInput.extend({ onlyOwnerKey: fileOwnerKeySchema.optional() }))
    .mutation(({ ctx, input }) =>
      softDeleteFile(ctx.useCaseContext, {
        id: input.id,
        ...(input.onlyOwnerKey !== undefined && { onlyOwnerKey: input.onlyOwnerKey }),
      })
    ),

  restore: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => restoreFile(ctx.useCaseContext, { id: input.id })),
})

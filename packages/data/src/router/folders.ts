import { z } from "zod"
import {
  createFolder,
  deleteFolder,
  getFolder,
  listFolders,
  moveFolder,
  renameFolder,
  reorderFolder,
  restoreFolder,
  undoFolderMove,
} from "../use-cases/folders"
import { createDataRouter } from "./init"
import { folderMoveSchema } from "./notebook-schemas"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)
const idInput = z.object({ id })

export const foldersRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listFolders(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getFolder(ctx.useCaseContext, { id: input.id })),

  create: workspaceProcedure
    .input(z.object({ id: id.optional(), parentId: id.optional(), name: z.string() }))
    .mutation(({ ctx, input }) =>
      createFolder(ctx.useCaseContext, {
        id: input.id,
        parentId: input.parentId,
        name: input.name,
      })
    ),

  rename: workspaceProcedure
    .input(z.object({ id, name: z.string() }))
    .mutation(({ ctx, input }) =>
      renameFolder(ctx.useCaseContext, { id: input.id, name: input.name })
    ),

  move: workspaceProcedure
    .input(z.object({ folderId: id, parentId: id, sortKey: z.string().min(1).optional() }))
    .mutation(({ ctx, input }) =>
      moveFolder(ctx.useCaseContext, {
        folderId: input.folderId,
        parentId: input.parentId,
        sortKey: input.sortKey,
      })
    ),

  undoMove: workspaceProcedure
    .input(z.object({ move: folderMoveSchema }))
    .mutation(({ ctx, input }) => undoFolderMove(ctx.useCaseContext, { move: input.move })),

  reorder: workspaceProcedure
    .input(z.object({ id, sortKey: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      reorderFolder(ctx.useCaseContext, { id: input.id, sortKey: input.sortKey })
    ),

  delete: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => deleteFolder(ctx.useCaseContext, { id: input.id })),

  restore: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => restoreFolder(ctx.useCaseContext, { id: input.id })),
})

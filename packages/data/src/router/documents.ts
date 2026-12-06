import { z } from "zod"
import {
  createDocument,
  deleteDocument,
  duplicateDocument,
  getDocument,
  listDocuments,
  moveDocument,
  renameDocument,
  restoreDocument,
  setDocumentIcon,
  undoDocumentMove,
} from "../use-cases/documents"
import { createDataRouter } from "./init"
import { documentMoveSchema } from "./notebook-schemas"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)
const idInput = z.object({ id })

export const documentsRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listDocuments(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getDocument(ctx.useCaseContext, { id: input.id })),

  create: workspaceProcedure
    .input(z.object({ id: id.optional(), folderId: id.optional(), title: z.string().optional() }))
    .mutation(({ ctx, input }) =>
      createDocument(ctx.useCaseContext, {
        id: input.id,
        folderId: input.folderId,
        title: input.title,
      })
    ),

  rename: workspaceProcedure
    .input(z.object({ id, title: z.string() }))
    .mutation(({ ctx, input }) =>
      renameDocument(ctx.useCaseContext, { id: input.id, title: input.title })
    ),

  move: workspaceProcedure
    .input(z.object({ documentId: id, folderId: id, sortKey: z.string().min(1).optional() }))
    .mutation(({ ctx, input }) =>
      moveDocument(ctx.useCaseContext, {
        documentId: input.documentId,
        folderId: input.folderId,
        sortKey: input.sortKey,
      })
    ),

  undoMove: workspaceProcedure
    .input(z.object({ move: documentMoveSchema }))
    .mutation(({ ctx, input }) => undoDocumentMove(ctx.useCaseContext, { move: input.move })),

  setIcon: workspaceProcedure
    .input(z.object({ id, icon: z.string().nullable() }))
    .mutation(({ ctx, input }) =>
      setDocumentIcon(ctx.useCaseContext, { id: input.id, icon: input.icon })
    ),

  duplicate: workspaceProcedure
    .input(z.object({ id, copyId: id.optional() }))
    .mutation(({ ctx, input }) =>
      duplicateDocument(ctx.useCaseContext, { id: input.id, copyId: input.copyId })
    ),

  delete: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => deleteDocument(ctx.useCaseContext, { id: input.id })),

  restore: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => restoreDocument(ctx.useCaseContext, { id: input.id })),
})

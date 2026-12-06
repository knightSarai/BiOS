import { z } from "zod"
import { ownerKeySchema, ownerSchema } from "../domain/owners"
import {
  attachDocument,
  createDocumentForOwner,
  detachDocument,
  ensureDailyNote,
  getDocumentDetails,
  getEntityDocuments,
  getNotebookTree,
  listOwners,
} from "../use-cases/notebook"
import { createDataRouter } from "./init"
import { dailyNoteFormatSchema } from "./notebook-schemas"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)
const linkInput = z.object({ documentId: id, ownerKey: ownerKeySchema })

export const notebookRouter = createDataRouter({
  tree: workspaceProcedure.query(({ ctx }) => getNotebookTree(ctx.useCaseContext)),

  owners: workspaceProcedure.query(({ ctx }) => listOwners(ctx.useCaseContext)),

  entityDocuments: workspaceProcedure
    .input(z.object({ owner: ownerSchema }))
    .query(({ ctx, input }) => getEntityDocuments(ctx.useCaseContext, { owner: input.owner })),

  documentDetails: workspaceProcedure
    .input(z.object({ documentId: id }))
    .query(({ ctx, input }) =>
      getDocumentDetails(ctx.useCaseContext, { documentId: input.documentId })
    ),

  createDocumentFor: workspaceProcedure
    .input(z.object({ owner: ownerSchema, documentId: id.optional() }))
    .mutation(({ ctx, input }) =>
      createDocumentForOwner(ctx.useCaseContext, {
        owner: input.owner,
        documentId: input.documentId,
      })
    ),

  ensureDailyNote: workspaceProcedure
    .input(z.object({ date: z.string(), format: dailyNoteFormatSchema, documentId: id.optional() }))
    .mutation(({ ctx, input }) =>
      ensureDailyNote(ctx.useCaseContext, {
        date: input.date,
        format: input.format,
        documentId: input.documentId,
      })
    ),

  attach: workspaceProcedure
    .input(linkInput)
    .mutation(({ ctx, input }) =>
      attachDocument(ctx.useCaseContext, {
        documentId: input.documentId,
        ownerKey: input.ownerKey,
      })
    ),

  detach: workspaceProcedure
    .input(linkInput)
    .mutation(({ ctx, input }) =>
      detachDocument(ctx.useCaseContext, {
        documentId: input.documentId,
        ownerKey: input.ownerKey,
      })
    ),
})

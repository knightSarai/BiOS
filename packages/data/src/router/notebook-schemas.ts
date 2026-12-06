import { z } from "zod"
import { workspaceGeneralSettingsSchema } from "@knight-os/core/schemas"
import { ownerKeySchema } from "../domain/owners"

export const documentMoveSchema = z.object({
  documentId: z.string().min(1),
  previous: z.object({ folderId: z.string().min(1), sortKey: z.string().min(1) }),
  expected: z.object({ folderId: z.string().min(1), sortKey: z.string().min(1) }),
  attachedOwner: ownerKeySchema.nullable(),
  removedAttachment: ownerKeySchema.nullable(),
})

export const folderMoveSchema = z.object({
  folderId: z.string().min(1),
  previous: z.object({
    parentId: z.string().min(1),
    sortKey: z.string().min(1),
    followsOwner: z.boolean(),
  }),
  expected: z.object({ parentId: z.string().min(1), sortKey: z.string().min(1) }),
  attachedOwner: ownerKeySchema.nullable(),
  attachedDocumentIds: z.array(z.string().min(1)),
})

export const dailyNoteFormatSchema = workspaceGeneralSettingsSchema.pick({
  dateOrder: true,
  dateSeparator: true,
})

import { z } from "zod"
import { fieldKindSchema } from "../domain/fields"
import {
  addFieldOption,
  addFieldToType,
  createActivityField,
  deleteActivityField,
  getActivityField,
  getFieldUsage,
  getOptionValueCount,
  linkFieldToType,
  listActivityFields,
  removeFieldOption,
  renameActivityField,
  renameFieldOption,
  setFieldOptions,
  unlinkFieldFromType,
} from "../use-cases/activity-fields"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)
const optionInput = z.object({ id: id.optional(), label: z.string() })
const newField = {
  id: id.optional(),
  name: z.string(),
  kind: fieldKindSchema,
  options: z.array(optionInput).optional(),
}
const typeLink = z.object({ typeId: id, fieldId: id })

export const activityFieldsRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listActivityFields(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(z.object({ id }))
    .query(({ ctx, input }) => getActivityField(ctx.useCaseContext, { id: input.id })),

  usage: workspaceProcedure.query(({ ctx }) => getFieldUsage(ctx.useCaseContext)),

  optionValueCount: workspaceProcedure
    .input(z.object({ fieldId: id, optionId: id }))
    .query(({ ctx, input }) =>
      getOptionValueCount(ctx.useCaseContext, {
        fieldId: input.fieldId,
        optionId: input.optionId,
      })
    ),

  create: workspaceProcedure
    .input(z.object(newField))
    .mutation(({ ctx, input }) =>
      createActivityField(ctx.useCaseContext, {
        id: input.id,
        name: input.name,
        kind: input.kind,
        options: input.options,
      })
    ),

  addToType: workspaceProcedure
    .input(z.object({ ...newField, typeId: id }))
    .mutation(({ ctx, input }) =>
      addFieldToType(ctx.useCaseContext, {
        typeId: input.typeId,
        id: input.id,
        name: input.name,
        kind: input.kind,
        options: input.options,
      })
    ),

  linkToType: workspaceProcedure
    .input(typeLink)
    .mutation(({ ctx, input }) =>
      linkFieldToType(ctx.useCaseContext, { typeId: input.typeId, fieldId: input.fieldId })
    ),

  unlinkFromType: workspaceProcedure
    .input(typeLink)
    .mutation(({ ctx, input }) =>
      unlinkFieldFromType(ctx.useCaseContext, { typeId: input.typeId, fieldId: input.fieldId })
    ),

  rename: workspaceProcedure
    .input(z.object({ fieldId: id, name: z.string() }))
    .mutation(({ ctx, input }) =>
      renameActivityField(ctx.useCaseContext, { fieldId: input.fieldId, name: input.name })
    ),

  setOptions: workspaceProcedure
    .input(z.object({ fieldId: id, options: z.array(optionInput) }))
    .mutation(({ ctx, input }) =>
      setFieldOptions(ctx.useCaseContext, { fieldId: input.fieldId, options: input.options })
    ),

  addOption: workspaceProcedure
    .input(z.object({ fieldId: id, id: id.optional(), label: z.string() }))
    .mutation(({ ctx, input }) =>
      addFieldOption(ctx.useCaseContext, {
        fieldId: input.fieldId,
        id: input.id,
        label: input.label,
      })
    ),

  renameOption: workspaceProcedure
    .input(z.object({ fieldId: id, optionId: id, label: z.string() }))
    .mutation(({ ctx, input }) =>
      renameFieldOption(ctx.useCaseContext, {
        fieldId: input.fieldId,
        optionId: input.optionId,
        label: input.label,
      })
    ),

  removeOption: workspaceProcedure
    .input(z.object({ fieldId: id, optionId: id }))
    .mutation(({ ctx, input }) =>
      removeFieldOption(ctx.useCaseContext, { fieldId: input.fieldId, optionId: input.optionId })
    ),

  delete: workspaceProcedure
    .input(z.object({ fieldId: id }))
    .mutation(({ ctx, input }) =>
      deleteActivityField(ctx.useCaseContext, { fieldId: input.fieldId })
    ),
})

import { z } from "zod"
import { formatDayLabel, isCivilDate } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"

export const FIELD_KINDS = [
  "text",
  "number",
  "date",
  "choice",
  "multiChoice",
  "checkbox",
  "url",
  "rating",
] as const

export const fieldKindSchema = z.enum(FIELD_KINDS)

export type FieldKind = z.infer<typeof fieldKindSchema>

export const fieldOptionSchema = z.object({ id: z.string().min(1), label: z.string() })

export type FieldOption = z.infer<typeof fieldOptionSchema>

export type FieldDefinition = {
  id: string
  kind: FieldKind
  options: FieldOption[]
}

export const fieldValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
])

export type FieldValue = z.infer<typeof fieldValueSchema>

export type FieldValues = Record<string, FieldValue>

export const fieldKindLabels: Record<FieldKind, string> = {
  text: "Text",
  number: "Number",
  date: "Date",
  choice: "Choice",
  multiChoice: "Multiple choice",
  checkbox: "Checkbox",
  url: "Link",
  rating: "Rating",
}

const civilDate = z.string().refine(isCivilDate, "Expected a YYYY-MM-DD date")

const valueSchema = (field: FieldDefinition) => {
  const optionIds = field.options.map((option) => option.id)
  switch (field.kind) {
    case "text":
      return z.string().trim().min(1)
    case "number":
      return z.number()
    case "date":
      return civilDate
    case "choice":
      return z.string().refine((id) => optionIds.includes(id))
    case "multiChoice":
      return z
        .array(z.string().refine((id) => optionIds.includes(id)))
        .min(1)
        .transform((ids) => [...new Set(ids)])
    case "checkbox":
      return z.boolean()
    case "url":
      return z.url()
    case "rating":
      return z.number().int().min(1).max(5)
  }
}

export class InvalidFieldValueError extends BadRequestError {}

export const withoutValue = (values: FieldValues, fieldId: string): FieldValues =>
  Object.fromEntries(Object.entries(values).filter(([id]) => id !== fieldId))

// Absent means unset, so a cleared value is dropped rather than stored as null.
export const setFieldValue = (
  values: FieldValues,
  field: FieldDefinition,
  value: unknown
): FieldValues => {
  const rest = withoutValue(values, field.id)
  if (value === null || value === undefined) return rest
  const parsed = valueSchema(field).safeParse(value)
  if (!parsed.success) {
    throw new InvalidFieldValueError(`Invalid ${fieldKindLabels[field.kind].toLowerCase()} value.`)
  }
  return { ...rest, [field.id]: parsed.data }
}

export const parseFieldValues = (
  fields: FieldDefinition[],
  values: Record<string, unknown>
): FieldValues =>
  fields.reduce<FieldValues>(
    (result, field) => setFieldValue(result, field, values[field.id]),
    {}
  )

// A value that no longer fits its field (removed option) is dropped; the field's other values stay.
const withoutRemovedOptions = (field: FieldDefinition, value: unknown) =>
  field.kind === "multiChoice" && Array.isArray(value)
    ? value.filter((id) => field.options.some((option) => option.id === id))
    : value

export const keepValidValues = (fields: FieldDefinition[], values: FieldValues): FieldValues =>
  fields.reduce<FieldValues>((result, field) => {
    const parsed = valueSchema(field).safeParse(withoutRemovedOptions(field, values[field.id]))
    return parsed.success ? { ...result, [field.id]: parsed.data } : result
  }, {})

// Checks one field's value after the field changed, leaving every other value as it is.
export const revalidateValue = (field: FieldDefinition, values: FieldValues): FieldValues => ({
  ...withoutValue(values, field.id),
  ...keepValidValues([field], values),
})

export const invalidFields = <Field extends FieldDefinition>(
  fields: Field[],
  values: Record<string, unknown>
) =>
  fields.filter((field) => {
    const value = values[field.id]
    if (value === null || value === undefined) return false
    return !valueSchema(field).safeParse(value).success
  })

export const kindHasOptions = (kind: FieldKind) => kind === "choice" || kind === "multiChoice"

const optionLabel = (field: FieldDefinition, id: string) =>
  field.options.find((option) => option.id === id)?.label ?? "Removed option"

export const formatFieldValue = (field: FieldDefinition, value: FieldValue) => {
  switch (field.kind) {
    case "date":
      return typeof value === "string" ? formatDayLabel(value) : String(value)
    case "choice":
      return typeof value === "string" ? optionLabel(field, value) : String(value)
    case "multiChoice":
      return Array.isArray(value)
        ? value.map((id) => optionLabel(field, id)).join(", ")
        : String(value)
    case "checkbox":
      return value === true ? "Yes" : "No"
    case "rating":
      return `${String(value)} of 5`
    default:
      return String(value)
  }
}

// Names match without regard to case, so "effort" and "Effort" are the same field name.
export const byFieldName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "accent" })

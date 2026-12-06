import { z } from "zod"
import {
  ACTIVITY_STATUSES,
  AREA_COLORS,
  isHexColor,
  OWNER_KINDS,
  TIMER_SOUNDS,
  type AreaColor,
} from "@knight-os/data"
import { McpToolError } from "./errors"

// A refine, not .min(1): the check stays out of tools/list, which every session loads.
export const nonEmpty = z
  .string()
  .trim()
  .refine((value) => value.length > 0, "Must not be empty.")

export const ref = nonEmpty

// References are explained once in the server instructions, not on every argument.
export const areaRef = ref
export const activityRef = ref
export const typeRef = ref
export const goalRef = ref
export const documentRef = ref
export const folderRef = ref

// The data layer's colour schema is a z.custom, which tools/list can't describe as JSON Schema.
export const colorInputSchema = z.union([
  z.enum(AREA_COLORS),
  z.string().regex(/^#[0-9a-f]{6}$/),
])

export const toColor = (color: string): AreaColor => {
  if (isHexColor(color)) return color
  const preset = AREA_COLORS.find((each) => each === color)
  if (preset) return preset
  throw new McpToolError("INVALID_ARGUMENTS", `"${color}" is not a colour.`)
}

export const statusSchema = z.enum(ACTIVITY_STATUSES)

export const timerSoundSchema = z.enum(TIMER_SOUNDS)

export const timerInputSchema = z
  .strictObject({
    mode: z.enum(["up", "down"]),
    seconds: z.number().int().min(1).max(86_400).optional(),
    sound: timerSoundSchema.optional(),
  })
  .refine(
    (timer) => (timer.mode === "down") === (timer.seconds !== undefined),
    {
      message:
        'A countdown needs seconds; a stopwatch ({mode:"up"}) takes none.',
    },
  )
  .meta({ id: "timer" })

export type TimerInput = z.infer<typeof timerInputSchema>

export const toTimerConfig = (timer: TimerInput) => {
  const sound = timer.sound ?? "none"
  if (timer.mode === "up") return { mode: "up" as const, sound }
  if (timer.seconds === undefined) {
    throw new McpToolError("INVALID_ARGUMENTS", "A countdown needs seconds.")
  }
  return { mode: "down" as const, seconds: timer.seconds, sound }
}

export const fieldValuesSchema = z.record(z.string(), z.unknown())

export const PATCH_OPS = [
  "replace",
  "insert_before",
  "insert_after",
  "prepend",
  "append",
  "replace_block",
  "insert_before_block",
  "insert_after_block",
  "delete_block",
] as const

// One flat object instead of a union per op keeps tools/list small; content-bridge checks
// which fields each op needs.
export const MAX_BODY_LENGTH = 512_000

const MAX_PATCH_TEXT_LENGTH = 128_000

const patchText = z.string().max(MAX_PATCH_TEXT_LENGTH)

export const contentPatchSchema = z.strictObject({
  op: z.enum(PATCH_OPS),
  oldText: patchText.optional(),
  newText: patchText.optional(),
  replaceAll: z.boolean().optional(),
  anchor: patchText.optional(),
  text: patchText.optional(),
  blockId: z.string().max(64).optional(),
  markdown: patchText.optional(),
})

export type ContentPatchInput = z.infer<typeof contentPatchSchema>

export const contentEditShape = {
  content: z.string().max(MAX_BODY_LENGTH).optional().describe("Replaces the body."),
  patch: z.array(contentPatchSchema).max(50).optional(),
  expectedHead: z.string().optional(),
  allowDeletingRichBlocks: z.boolean().optional(),
}

export const ownerRefSchema = z.strictObject({
  kind: z.enum(OWNER_KINDS),
  ref,
})

export const pageShape = {
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
}

export const projectionShape = {
  fields: z.array(z.string()).optional().describe("Keys to return per item."),
}

export const compactShape = {
  compact: z.boolean().optional().describe("Rows as {columns, rows}."),
}

export const confirmShape = {
  confirm: z.boolean().optional(),
  confirmationToken: z.string().optional(),
}

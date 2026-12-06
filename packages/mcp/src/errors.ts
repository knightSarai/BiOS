import { z } from "zod"
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from "@knight-os/core/errors"
import {
  ContentPatchError,
  RichContentDeletionError,
  UnsupportedSchemaVersionError,
} from "@knight-os/editor-core"

export class McpToolError extends Error {
  readonly code: string
  readonly nextStep?: string
  readonly details: Record<string, unknown>

  constructor(
    code: string,
    message: string,
    options: { nextStep?: string; details?: Record<string, unknown> } = {}
  ) {
    super(message)
    this.name = "McpToolError"
    this.code = code
    this.nextStep = options.nextStep
    this.details = options.details ?? {}
  }

  toPayload() {
    return {
      error: this.code,
      message: this.message,
      ...(this.nextStep ? { nextStep: this.nextStep } : {}),
      ...this.details,
    }
  }
}

const REREAD =
  "Read the body again (get_document or get_activity with includeBlockIds: true) and retry with an anchor that matches exactly once, or target the block by blockId."

// Domain messages are written for people and never carry ids or titles from other areas,
// so they pass through; anything unknown is reported without its message or stack.
export const toMcpToolError = (error: unknown): McpToolError => {
  if (error instanceof McpToolError) return error
  if (error instanceof RichContentDeletionError) {
    return new McpToolError(error.code, error.message, {
      nextStep:
        "Keep the <bios-drawing>, <bios-image>, <bios-file> and <bios-activity> tags in your edit. Only pass allowDeletingRichBlocks: true after the user explicitly confirms deleting them.",
      details: { blocks: error.blocks },
    })
  }
  if (error instanceof ContentPatchError) {
    return new McpToolError(error.code, error.message, {
      nextStep: REREAD,
      details: { opIndex: error.opIndex, reason: error.reason },
    })
  }
  if (error instanceof UnsupportedSchemaVersionError) {
    return new McpToolError(error.code, error.message, {
      nextStep: "Tell the user this body was edited in a newer app version and must be edited in the app.",
    })
  }
  if (error instanceof z.ZodError) return invalidArguments(error)
  if (error instanceof NotFoundError) return new McpToolError("NOT_FOUND", error.message)
  if (error instanceof ConflictError) return new McpToolError("CONFLICT", error.message)
  if (error instanceof BadRequestError) return new McpToolError("INVALID_REQUEST", error.message)
  if (error instanceof ForbiddenError) return new McpToolError("SCOPE_FORBIDDEN", error.message)
  if (error instanceof UnauthorizedError) return new McpToolError("UNAUTHORIZED", error.message)
  return new McpToolError("INTERNAL_ERROR", "Something went wrong running this tool.", {
    nextStep: "Retry once; if it fails again, tell the user the tool failed.",
  })
}

const listed = (values: readonly unknown[]) => values.map((value) => String(value)).join(", ")

// allowedKeys are the tool's top-level arguments, named on a top-level typo so the model can
// fix it without looking the schema up again.
export const invalidArguments = (error: z.ZodError, allowedKeys: readonly string[] = []) => {
  const unknownTopLevel = error.issues.some(
    (issue) => issue.code === "unrecognized_keys" && issue.path.length === 0
  )
  const allowedValues = Object.fromEntries(
    error.issues.flatMap((issue) =>
      issue.code === "invalid_value" ? [[issue.path.join(".") || "value", issue.values]] : []
    )
  )
  const hints = [
    "Fix the arguments to match the tool's input schema and call again. Unknown keys are rejected, never ignored.",
    ...(unknownTopLevel && allowedKeys.length > 0 ? [`Allowed arguments: ${listed(allowedKeys)}.`] : []),
    ...Object.entries(allowedValues).map(([path, values]) => `Allowed values for ${path}: ${listed(values)}.`),
  ]
  return new McpToolError("INVALID_ARGUMENTS", z.prettifyError(error), {
    nextStep: hints.join(" "),
    details: {
      ...(unknownTopLevel && allowedKeys.length > 0 ? { allowedKeys } : {}),
      ...(Object.keys(allowedValues).length > 0 ? { allowedValues } : {}),
    },
  })
}

export const scopeForbidden = (message: string, nextStep?: string) =>
  new McpToolError("SCOPE_FORBIDDEN", message, { nextStep })

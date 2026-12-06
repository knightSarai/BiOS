import { ToolSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import type { McpServerContext, McpToolMode } from "./context"
import { invalidArguments, McpToolError } from "./errors"
import { inlineCheapDefinitions, stripSchemaNoise } from "./json-schema"
import { assertWrite, canWrite } from "./policy"
import { runTool } from "./telemetry"

// write: Undo-able or additive. destructive: removes something for good, or replaces content.
export type ToolAccess = "read" | "write" | "destructive"

export const TOOL_DOMAINS = [
  "workspace",
  "areas",
  "goals",
  "schema",
  "activities",
  "timers",
  "notebook",
  "drawings",
  "trash",
] as const

export type ToolDomain = (typeof TOOL_DOMAINS)[number]

export type ToolDefinition<Shape extends z.ZodRawShape> = {
  name: string
  description: string
  access: ToolAccess
  domain: ToolDomain
  idempotent?: boolean
  // Tools the token's scope could never use are left out, so the model doesn't waste calls.
  available?: (ctx: McpServerContext) => boolean
  input: Shape
  run: (args: z.output<z.ZodObject<Shape>>, ctx: McpServerContext) => Promise<unknown>
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>

export type RegisteredTool = {
  tool: Tool
  access: ToolAccess
  domain: ToolDomain
  handler: ToolHandler
}

export type ToolRegistry = {
  tools: Map<string, RegisteredTool>
  // Tools left out, with why, so a call to one still gets a useful answer.
  hidden: Map<string, string>
  // Every real tool name, hidden ones included, with its argument names; telemetry logs nothing else.
  inputKeys: Map<string, readonly string[]>
}

export const createToolRegistry = (): ToolRegistry => ({ tools: new Map(), hidden: new Map(), inputKeys: new Map() })

export type ToolRegistrar = <Shape extends z.ZodRawShape>(definition: ToolDefinition<Shape>) => void

// readOnlyHint and idempotentHint default to false, so they are only sent when true;
// destructiveHint defaults to true, so it is always sent on writes.
export const annotationsFor = (access: ToolAccess, idempotent: boolean | undefined) =>
  access === "read"
    ? { readOnlyHint: true }
    : {
        destructiveHint: access === "destructive",
        ...(idempotent ? { idempotentHint: true } : {}),
      }

// Every tool is listed on every session, so its schema leaves out what says nothing: the
// $schema header, and propertyNames {type: "string"} on records (JSON keys always are).
export const inputJsonSchema = (schema: z.ZodObject) => {
  const { $schema: _schema, ...json } = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    reused: "ref",
    override: ({ jsonSchema }) => {
      const names = jsonSchema.propertyNames
      if (typeof names === "object" && names.type === "string" && Object.keys(names).length === 1) {
        delete jsonSchema.propertyNames
      }
    },
  })
  return ToolSchema.shape.inputSchema.parse(stripSchemaNoise(inlineCheapDefinitions(json)))
}

export const createToolRegistrar =
  (ctx: McpServerContext, registry: ToolRegistry): ToolRegistrar =>
  (definition) => {
    registry.inputKeys.set(definition.name, Object.keys(definition.input))
    if (definition.access !== "read" && !canWrite(ctx.scope)) {
      registry.hidden.set(definition.name, "This token is read-only.")
      return
    }
    if (definition.available && !definition.available(ctx)) {
      registry.hidden.set(definition.name, "It is outside this token's scope.")
      return
    }
    const schema = z.strictObject(definition.input)
    registry.tools.set(definition.name, {
      tool: {
        name: definition.name,
        description: definition.description,
        inputSchema: inputJsonSchema(schema),
        annotations: annotationsFor(definition.access, definition.idempotent),
      },
      access: definition.access,
      domain: definition.domain,
      handler: (args) =>
        runTool(ctx, definition.name, args, async () => {
          if (definition.access !== "read") assertWrite(ctx)
          const parsed = schema.safeParse(args)
          if (!parsed.success) throw invalidArguments(parsed.error, Object.keys(definition.input))
          return definition.run(parsed.data, ctx)
        }),
    })
  }

export const toolNotAvailable = (name: string, reason: string | undefined, mode: McpToolMode) =>
  new McpToolError(
    "TOOL_NOT_AVAILABLE",
    reason ? `${name} isn't available here. ${reason}` : `There is no tool called ${name}.`,
    {
      nextStep: reason
        ? "Tell the user this connection can't do that; don't retry with another tool to get around it."
        : mode === "compact"
          ? "Call bios_describe to see the tools this connection has."
          : "Use one of the tools from tools/list.",
    }
  )

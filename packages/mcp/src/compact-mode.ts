import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { modeOf, type McpServerContext } from "./context"
import {
  annotationsFor,
  inputJsonSchema,
  TOOL_DOMAINS,
  toolNotAvailable,
  type RegisteredTool,
  type ToolAccess,
  type ToolDomain,
  type ToolRegistry,
} from "./define-tool"
import { McpToolError } from "./errors"
import { canWrite } from "./policy"
import { runTool } from "./telemetry"

export const CORE_TOOLS = [
  "get_workspace_overview",
  "list_activities",
  "save_activity",
  "control_timer",
  "get_or_create_daily_note",
  "get_document",
] as const

type MetaTool = { tool: Tool; handler: (args: Record<string, unknown>) => Promise<CallToolResult> }

const MAX_DESCRIBED_TOOLS = 32
const MAX_DESCRIBED_DOMAINS = 10

const unique = <T>(values: readonly T[]) => [...new Set(values)]

const describeInput = z.strictObject({
  domain: z
    .union([z.enum(TOOL_DOMAINS), z.array(z.enum(TOOL_DOMAINS)).max(MAX_DESCRIBED_DOMAINS).transform(unique)])
    .optional(),
  tool: z.union([z.string(), z.array(z.string()).max(MAX_DESCRIBED_TOOLS).transform(unique)]).optional(),
})

const dispatchInput = z.strictObject({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()).optional(),
})

const summaryOf = (description: string) => {
  const firstLine = description.split("\n")[0] ?? description
  const sentence = /^.+?[.!?](?=\s|$)/.exec(firstLine)?.[0]
  return sentence ?? firstLine
}

const detailOf = (entry: RegisteredTool) => ({
  name: entry.tool.name,
  access: entry.access,
  description: entry.tool.description,
  inputSchema: entry.tool.inputSchema,
})

const isWriteAccess = (access: ToolAccess) => access !== "read"

const wrongDispatch = (name: string, access: ToolAccess) =>
  isWriteAccess(access)
    ? new McpToolError("WRONG_DISPATCH_TOOL", `${name} changes data, so bios_read can't run it.`, {
        nextStep: `Call bios_write with tool "${name}".`,
      })
    : new McpToolError("WRONG_DISPATCH_TOOL", `${name} only reads, so bios_write doesn't run it.`, {
        nextStep: `Call bios_read with tool "${name}".`,
      })

const parseOrReport = async <T>(
  ctx: McpServerContext,
  metaName: string,
  schema: z.ZodType<T>,
  args: Record<string, unknown>,
  run: (parsed: T) => Promise<CallToolResult>
) => {
  const parsed = schema.safeParse(args)
  if (!parsed.success) return runTool(ctx, metaName, args, () => Promise.reject(parsed.error))
  return run(parsed.data)
}

// The dispatched tool's own handler reports telemetry under its own name, so a call through
// bios_read or bios_write is logged once, as the tool that ran.
const dispatcher =
  (ctx: McpServerContext, registry: ToolRegistry, metaName: string, accepts: (access: ToolAccess) => boolean) =>
  (raw: Record<string, unknown>) =>
    parseOrReport(ctx, metaName, dispatchInput, raw, async ({ tool, args = {} }) => {
      const entry = registry.tools.get(tool)
      if (!entry) {
        return runTool(ctx, tool, args, () =>
          Promise.reject(toolNotAvailable(tool, registry.hidden.get(tool), modeOf(ctx)))
        )
      }
      if (!accepts(entry.access)) return runTool(ctx, tool, args, () => Promise.reject(wrongDispatch(tool, entry.access)))
      return entry.handler(args)
    })

const toolDetail = (registry: ToolRegistry, name: string) => {
  const entry = registry.tools.get(name)
  if (!entry) throw toolNotAvailable(name, registry.hidden.get(name), "compact")
  return detailOf(entry)
}

const domainDetail = (registry: ToolRegistry, direct: ReadonlySet<string>, domain: ToolDomain) => {
  const inDomain = [...registry.tools.values()].filter((entry) => entry.domain === domain)
  if (inDomain.length === 0) {
    throw new McpToolError("TOOL_NOT_AVAILABLE", `This connection has no ${domain} tools.`, {
      nextStep: "Tell the user this connection can't do that; don't retry with another tool to get around it.",
    })
  }
  const listed = inDomain.filter((entry) => direct.has(entry.tool.name)).map((entry) => entry.tool.name)
  return {
    domain,
    tools: inDomain.filter((entry) => !direct.has(entry.tool.name)).map(detailOf),
    listedDirectly: listed.length > 0 ? listed : undefined,
  }
}

const describe = (registry: ToolRegistry, direct: ReadonlySet<string>, input: z.infer<typeof describeInput>) => {
  if (input.domain !== undefined && input.tool !== undefined) {
    throw new McpToolError("INVALID_ARGUMENTS", "Pass domain or tool, not both.")
  }
  if (typeof input.tool === "string") return toolDetail(registry, input.tool)
  if (input.tool !== undefined) return { tools: input.tool.map((name) => toolDetail(registry, name)) }
  if (typeof input.domain === "string") return domainDetail(registry, direct, input.domain)
  if (input.domain !== undefined) return { domains: input.domain.map((domain) => domainDetail(registry, direct, domain)) }
  const domains: Record<string, { name: string; access: ToolAccess; summary: string }[]> = {}
  for (const entry of registry.tools.values()) {
    if (direct.has(entry.tool.name)) continue
    const tools = (domains[entry.domain] ??= [])
    tools.push({ name: entry.tool.name, access: entry.access, summary: summaryOf(entry.tool.description ?? "") })
  }
  return { listedDirectly: [...direct], domains }
}

export const createCompactTools = (ctx: McpServerContext, registry: ToolRegistry) => {
  const direct = new Set<string>(CORE_TOOLS.filter((name) => registry.tools.has(name)))
  const meta = new Map<string, MetaTool>()
  registry.inputKeys.set("bios_describe", Object.keys(describeInput.shape))
  registry.inputKeys.set("bios_read", Object.keys(dispatchInput.shape))
  registry.inputKeys.set("bios_write", Object.keys(dispatchInput.shape))
  meta.set("bios_describe", {
    tool: {
      name: "bios_describe",
      description:
        "Tools beyond the listed ones. No arguments: an index by domain. domain: every tool in it with description and inputSchema. tool: that tool. Either takes a list.",
      inputSchema: inputJsonSchema(describeInput),
      annotations: annotationsFor("read", undefined),
    },
    handler: (raw) =>
      parseOrReport(ctx, "bios_describe", describeInput, raw, (input) =>
        runTool(ctx, "bios_describe", raw, async () => describe(registry, direct, input))
      ),
  })
  meta.set("bios_read", {
    tool: {
      name: "bios_read",
      description: "Run a read-only tool from bios_describe with its args.",
      inputSchema: inputJsonSchema(dispatchInput),
      annotations: annotationsFor("read", undefined),
    },
    handler: dispatcher(ctx, registry, "bios_read", (access) => !isWriteAccess(access)),
  })
  if (canWrite(ctx.scope)) {
    meta.set("bios_write", {
      tool: {
        name: "bios_write",
        description: "Run a tool from bios_describe that changes data, with its args.",
        inputSchema: inputJsonSchema(dispatchInput),
        annotations: annotationsFor("destructive", undefined),
      },
      handler: dispatcher(ctx, registry, "bios_write", isWriteAccess),
    })
  } else {
    registry.hidden.set("bios_write", "This token is read-only.")
  }
  return {
    listed: [
      ...[...direct].flatMap((name) => {
        const entry = registry.tools.get(name)
        return entry ? [entry.tool] : []
      }),
      ...[...meta.values()].map((each) => each.tool),
    ],
    meta,
  }
}

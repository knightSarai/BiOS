import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { createCompactTools } from "./compact-mode"
import { modeOf, type McpServerContext } from "./context"
import { createToolRegistrar, createToolRegistry, toolNotAvailable, type ToolRegistry } from "./define-tool"
import { serverInstructions } from "./instructions"
import { runTool } from "./telemetry"
import { registerActivityTools } from "./tools/activities"
import { registerDrawingTools } from "./tools/drawings"
import { registerNotebookTools } from "./tools/notebook"
import { registerSchemaTools } from "./tools/schema"
import { registerTimerTools } from "./tools/timers"
import { registerTrashTools } from "./tools/trash"
import { registerWorkspaceTools } from "./tools/workspace"

export const SERVER_NAME = "bios"
export const SERVER_VERSION = "0.1.0"

// The low-level Server, not McpServer: tools/call validates arguments itself, so unknown
// tools and invalid arguments come back as the same JSON errors as every other failure and
// reach telemetry exactly once.
export type BiosMcpServerOptions = {
  // Sees every tool call as it starts, so a transport can wait for it before letting go.
  track?: (work: Promise<unknown>) => void
}

// Tool names and argument keys come from the caller, so only ones a tool really has are
// passed on to telemetry.
const knownToolsOnly = (
  registry: ToolRegistry,
  report: McpServerContext["onTelemetry"]
): McpServerContext["onTelemetry"] =>
  report &&
  ((event) => {
    const keys = registry.inputKeys.get(event.tool)
    return report({
      ...event,
      tool: keys ? event.tool : "unknown",
      argKeys: keys ? event.argKeys.filter((key) => keys.includes(key)) : [],
    })
  })

export const createBiosMcpServer = (outer: McpServerContext, options: BiosMcpServerOptions = {}) => {
  const registry = createToolRegistry()
  const ctx: McpServerContext = { ...outer, onTelemetry: knownToolsOnly(registry, outer.onTelemetry) }
  const mode = modeOf(ctx)
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(mode), capabilities: { tools: {} } }
  )
  const register = createToolRegistrar(ctx, registry)
  registerWorkspaceTools(register)
  registerSchemaTools(register)
  registerActivityTools(register)
  registerTimerTools(register)
  registerNotebookTools(register)
  registerDrawingTools(register)
  registerTrashTools(register)
  const compact = mode === "compact" ? createCompactTools(ctx, registry) : null
  const listed = compact ? compact.listed : [...registry.tools.values()].map((entry) => entry.tool)
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed }))
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const { name, arguments: args = {} } = request.params
    const handler = compact?.meta.get(name)?.handler ?? registry.tools.get(name)?.handler
    const work = handler
      ? handler(args)
      : runTool(ctx, name, args, () => Promise.reject(toolNotAvailable(name, registry.hidden.get(name), mode)))
    options.track?.(work)
    return work
  })
  return server
}

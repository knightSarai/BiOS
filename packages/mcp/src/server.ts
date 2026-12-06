import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { createCompactTools } from "./compact-mode"
import { modeOf, type McpServerContext } from "./context"
import { createToolRegistrar, createToolRegistry, toolNotAvailable } from "./define-tool"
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

// One server per request: the context carries the caller's workspace, scope and DB lease.
// The low-level Server, not McpServer: tools/call validates arguments itself, so unknown
// tools and invalid arguments come back as the same JSON errors as every other failure and
// reach telemetry exactly once.
// In compact mode a tool left out of tools/list still answers a direct call by name.
export type BiosMcpServerOptions = {
  // Sees every tool call as it starts, so a transport can wait for it before letting go.
  track?: (work: Promise<unknown>) => void
}

export const createBiosMcpServer = (ctx: McpServerContext, options: BiosMcpServerOptions = {}) => {
  const mode = modeOf(ctx)
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(mode), capabilities: { tools: {} } }
  )
  const registry = createToolRegistry()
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

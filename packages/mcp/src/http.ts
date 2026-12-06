import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { McpServerContext } from "./context"
import { createBiosMcpServer } from "./server"

// Stateless Streamable HTTP: a fresh server and transport per request, answered as plain
// JSON, so nothing outlives the request's workspace lease.
export const handleMcpHttpRequest = async (request: Request, ctx: McpServerContext) => {
  const server = createBiosMcpServer(ctx)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request)
  } finally {
    await transport.close()
    await server.close()
  }
}

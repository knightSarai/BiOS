import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { McpServerContext } from "./context"
import { createBiosMcpServer } from "./server"

export const MAX_MCP_REQUEST_BYTES = 2 * 1024 * 1024
export const MCP_REQUEST_TIMEOUT_MS = 120_000

const jsonRpcError = (status: number, code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status })

export type McpRequestBody = { ok: true; body: unknown } | { ok: false; response: Response }

const readCapped = async (request: Request, maxBytes: number) => {
  if (request.body === null) return ""
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let received = 0
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      received += value.byteLength
      if (received > maxBytes) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

// Read once, before any workspace lease is taken: an oversized body or a batch never reaches
// a tool. Batches are refused because, in JSON response mode, a batch whose request is
// cancelled inside the same batch never gets its response and would hold the lease.
export const readMcpRequestBody = async (
  request: Request,
  maxBytes = MAX_MCP_REQUEST_BYTES
): Promise<McpRequestBody> => {
  const tooLarge = () =>
    jsonRpcError(413, -32000, `The request body is larger than ${maxBytes} bytes.`)
  if (Number(request.headers.get("content-length")) > maxBytes) return { ok: false, response: tooLarge() }
  const text = await readCapped(request, maxBytes)
  if (text === null) return { ok: false, response: tooLarge() }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { ok: false, response: jsonRpcError(400, -32700, "Parse error: Invalid JSON") }
  }
  if (Array.isArray(body)) {
    return {
      ok: false,
      response: jsonRpcError(400, -32600, "Batch requests aren't supported; send one JSON-RPC message per request."),
    }
  }
  return { ok: true, body }
}

export type McpHttpOptions = {
  // Already read with readMcpRequestBody; read here when absent.
  parsedBody?: unknown
  maxBytes?: number
  timeoutMs?: number
}

// Stateless Streamable HTTP: a fresh server and transport per request, answered as plain
// JSON, so nothing outlives the request's workspace lease. When the client goes away or the
// request runs too long, the transport closes at once, but the response waits for any tool
// call already running, so its database work ends before the lease is released.
export const handleMcpHttpRequest = async (
  request: Request,
  ctx: McpServerContext,
  options: McpHttpOptions = {}
) => {
  let parsedBody = options.parsedBody
  if (request.method === "POST" && parsedBody === undefined) {
    const read = await readMcpRequestBody(request, options.maxBytes)
    if (!read.ok) return read.response
    parsedBody = read.body
  }
  const inFlight = new Set<Promise<unknown>>()
  const server = createBiosMcpServer(ctx, {
    track: (work) => {
      inFlight.add(work)
      void work.finally(() => inFlight.delete(work)).catch(() => undefined)
    },
  })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<Response>((resolve) => {
    timer = setTimeout(
      () => resolve(jsonRpcError(504, -32001, "The request took too long.")),
      options.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS
    )
    onAbort = () => resolve(jsonRpcError(400, -32001, "The client closed the request."))
    if (request.signal.aborted) onAbort()
    else request.signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    await server.connect(transport)
    return await Promise.race([transport.handleRequest(request, { parsedBody }), stopped])
  } finally {
    clearTimeout(timer)
    if (onAbort) request.signal.removeEventListener("abort", onAbort)
    await transport.close()
    await server.close()
    await Promise.allSettled([...inFlight])
  }
}

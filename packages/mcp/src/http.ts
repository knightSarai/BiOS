import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { McpServerContext } from "./context"
import { createBiosMcpServer } from "./server"

export const MAX_MCP_REQUEST_BYTES = 2 * 1024 * 1024
export const MCP_REQUEST_TIMEOUT_MS = 120_000

const jsonRpcError = (status: number, code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status })

// One clock for the whole request, the body upload included, that also stops when the client
// goes away.
export const mcpRequestDeadline = (request: Request, timeoutMs = MCP_REQUEST_TIMEOUT_MS) =>
  AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])

const isTimeout = (signal: AbortSignal) =>
  signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"

type ToolOutcome = "none" | "completed" | "failed" | "unknown"

const isErrorResult = (value: unknown) =>
  typeof value === "object" && value !== null && "isError" in value && value.isError === true

// Tools still running when the clock ran out are waited for, so their outcome is known by the
// time the client hears back; only a call that threw outside its own error handling is unknown.
const outcomeOf = (settled: readonly PromiseSettledResult<unknown>[]): ToolOutcome => {
  if (settled.length === 0) return "none"
  if (settled.some((each) => each.status === "rejected")) return "unknown"
  return settled.some((each) => each.status === "fulfilled" && isErrorResult(each.value)) ? "failed" : "completed"
}

const TIMEOUT_MESSAGES: Record<ToolOutcome, string> = {
  none: "The request took too long.",
  completed:
    "The request took too long to answer, but the tool call completed and anything it changed was saved. Don't repeat it; read back what it changed if you need the result.",
  failed: "The request took too long, and the tool call failed. Call it again to see the error.",
  unknown:
    "The request took too long, but the tool call kept running and may have completed. Re-read what it changes before retrying.",
}

const stoppedResponse = (signal: AbortSignal, outcome: ToolOutcome) =>
  isTimeout(signal)
    ? jsonRpcError(504, -32001, TIMEOUT_MESSAGES[outcome])
    : jsonRpcError(400, -32001, "The client closed the request.")

export type McpRequestBody = { ok: true; body: unknown } | { ok: false; response: Response }

type ReadResult = { kind: "text"; text: string } | { kind: "too-large" } | { kind: "stopped" }

const readCapped = async (request: Request, maxBytes: number, signal: AbortSignal): Promise<ReadResult> => {
  if (request.body === null) return { kind: "text", text: "" }
  const reader = request.body.getReader()
  const cancel = () => void reader.cancel(signal.reason).catch(() => undefined)
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  const decoder = new TextDecoder()
  let received = 0
  let text = ""
  try {
    for (;;) {
      const chunk = await reader.read().catch((error: unknown) => {
        if (signal.aborted) return null
        throw error
      })
      if (chunk === null || signal.aborted) return { kind: "stopped" }
      if (chunk.done) return { kind: "text", text: text + decoder.decode() }
      received += chunk.value.byteLength
      if (received > maxBytes) {
        void reader.cancel().catch(() => undefined)
        return { kind: "too-large" }
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
}

export type McpRequestBodyOptions = {
  maxBytes?: number
  signal?: AbortSignal
}

// Read once, before any workspace lease is taken: an oversized body or a batch never reaches
// a tool. Batches are refused because, in JSON response mode, a batch whose request is
// cancelled inside the same batch never gets its response and would hold the lease.
export const readMcpRequestBody = async (
  request: Request,
  { maxBytes = MAX_MCP_REQUEST_BYTES, signal = mcpRequestDeadline(request) }: McpRequestBodyOptions = {}
): Promise<McpRequestBody> => {
  const tooLarge = () =>
    jsonRpcError(413, -32000, `The request body is larger than ${maxBytes} bytes.`)
  if (Number(request.headers.get("content-length")) > maxBytes) return { ok: false, response: tooLarge() }
  const read = await readCapped(request, maxBytes, signal)
  if (read.kind === "too-large") return { ok: false, response: tooLarge() }
  if (read.kind === "stopped") return { ok: false, response: stoppedResponse(signal, "none") }
  let body: unknown
  try {
    body = JSON.parse(read.text)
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
  parsedBody?: unknown
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
}

// Stateless Streamable HTTP: a fresh server and transport per request, answered as plain
// JSON, so nothing outlives the request's workspace lease. When the client goes away or the
// deadline passes, the transport closes at once, but this only returns once every tool call
// it started has settled, so the caller can release the lease straight after, and a timeout
// can say how the call ended. Past the deadline nothing new is dispatched.
export const handleMcpHttpRequest = async (
  request: Request,
  ctx: McpServerContext,
  options: McpHttpOptions = {}
) => {
  const signal = options.signal ?? mcpRequestDeadline(request, options.timeoutMs)
  let parsedBody = options.parsedBody
  if (request.method === "POST" && parsedBody === undefined) {
    const read = await readMcpRequestBody(request, { maxBytes: options.maxBytes, signal })
    if (!read.ok) return read.response
    parsedBody = read.body
  }
  const started: Promise<unknown>[] = []
  const server = createBiosMcpServer(ctx, { track: (work) => started.push(work) })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  let onAbort: (() => void) | undefined
  const stopped = new Promise<"stopped">((resolve) => {
    onAbort = () => resolve("stopped")
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  let first: Response | "stopped"
  let settled: PromiseSettledResult<unknown>[]
  try {
    await server.connect(transport)
    first = signal.aborted
      ? "stopped"
      : await Promise.race([transport.handleRequest(request, { parsedBody }), stopped])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    await transport.close()
    await server.close()
    settled = await Promise.allSettled(started)
  }
  return first === "stopped" ? stoppedResponse(signal, outcomeOf(settled)) : first
}

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { now, parseUtc } from "@knight-os/core/datetime"
import { modeOf, type McpServerContext, type McpTelemetryEvent } from "./context"
import { toMcpToolError } from "./errors"

// Absent reads as unset, so nulls in records only cost the model tokens. Arrays keep theirs:
// a position there can carry meaning.
export const compact = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(compact)
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) continue
    out[key] = compact(entry)
  }
  return out
}

const byteLength = (text: string) => new TextEncoder().encode(text).length

const report = async (ctx: McpServerContext, event: McpTelemetryEvent) => {
  if (!ctx.onTelemetry) return
  try {
    await ctx.onTelemetry(event)
  } catch {
    // A failing sink never fails the tool call it describes.
  }
}

export const runTool = async (
  ctx: McpServerContext,
  tool: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>
): Promise<CallToolResult> => {
  const started = performance.now()
  let text: string
  let ok: boolean
  let errorCode: string | undefined
  try {
    text = JSON.stringify(compact((await run()) ?? { ok: true }))
    ok = true
  } catch (error) {
    const toolError = toMcpToolError(error)
    text = JSON.stringify(toolError.toPayload())
    ok = false
    errorCode = toolError.code
  }
  await report(ctx, {
    timestamp: parseUtc(now()),
    tool,
    mode: modeOf(ctx),
    args,
    argKeys: Object.keys(args),
    ok,
    ...(errorCode ? { errorCode } : {}),
    responseBytes: byteLength(text),
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    workspaceId: ctx.workspace.id,
    userId: ctx.user.id,
    ...(ctx.keyId ? { keyId: ctx.keyId } : {}),
  })
  return ok
    ? { content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }], isError: true }
}

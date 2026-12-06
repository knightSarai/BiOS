import type { NormalizedMcpKeyScope } from "@knight-os/auth/services"
import type { DailyNoteFormat, UseCaseContext } from "@knight-os/data"

// full lists every tool; compact lists the core ones plus bios_describe, bios_read and
// bios_write, which reach the rest.
export type McpToolMode = "full" | "compact"

export type McpTelemetryEvent = {
  timestamp: string
  tool: string
  mode: McpToolMode
  args: Record<string, unknown>
  ok: boolean
  errorCode?: string
  responseBytes: number
  durationMs: number
  workspaceId: string
  userId: string
  keyId?: string
}

export type McpServerContext = {
  user: { id: string; name?: string | null; email?: string | null }
  workspace: { id: string; name: string; slug: string }
  role: string
  scope: NormalizedMcpKeyScope
  useCaseContext: UseCaseContext
  appBaseUrl: string
  getDailyNoteFormat: () => Promise<DailyNoteFormat>
  // "today", day boundaries and per-day summaries are read in this IANA zone; UTC when absent.
  timezone?: string
  keyId?: string
  mode?: McpToolMode
  onTelemetry?: (event: McpTelemetryEvent) => void | Promise<void>
}

// Several use cases in one write: every call shares the outer transaction's repos, so the
// whole tool call lands or none of it does.
export const atomically = <T>(
  ctx: McpServerContext,
  fn: (inner: McpServerContext) => Promise<T>
) =>
  ctx.useCaseContext.withTransaction((repos) =>
    fn({
      ...ctx,
      useCaseContext: {
        workspaceId: ctx.useCaseContext.workspaceId,
        repos,
        withTransaction: (inner) => inner(repos),
      },
    })
  )

export const timezoneOf = (ctx: McpServerContext) => ctx.timezone ?? "UTC"

export const modeOf = (ctx: McpServerContext): McpToolMode => ctx.mode ?? "full"

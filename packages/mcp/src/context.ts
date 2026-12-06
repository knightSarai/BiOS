import type { NormalizedMcpKeyScope } from "@knight-os/auth/services"
import type { DailyNoteFormat, UseCaseContext } from "@knight-os/data"

export type McpToolMode = "full" | "compact"

export type McpTelemetryEvent = {
  timestamp: string
  tool: string
  mode: McpToolMode
  args: Record<string, unknown>
  // The argument names the tool accepts that this call passed; safe to log, unlike args.
  argKeys: string[]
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
  // Signs delete_permanently confirmations; without it nothing can be deleted for good.
  confirmationSecret?: string
  onTelemetry?: (event: McpTelemetryEvent) => void | Promise<void>
}

// Every use case inside shares the outer transaction's repos, so the tool call lands whole
// or not at all.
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

import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import type { McpTelemetryLine } from "@knight-os/server/mcp"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))
const NO_SCENARIO = "(none)"

const { positionals } = parseArgs({ allowPositionals: true })
const invokedFrom = process.env.INIT_CWD ?? process.cwd()
const [pathArg] = positionals
const path = pathArg
  ? isAbsolute(pathArg)
    ? pathArg
    : resolve(invokedFrom, pathArg)
  : join(REPO_ROOT, ".mcp-eval", "telemetry.jsonl")

if (!existsSync(path)) {
  console.error(`No telemetry at ${path}. Start bios with MCP_TELEMETRY_LOG set and run a scenario first.`)
  process.exit(1)
}

// Lines written before modes existed have none: they are full-mode calls.
type StoredRecord = Omit<McpTelemetryLine, "mode" | "argKeys"> & { mode?: McpTelemetryLine["mode"] }

const isFiniteNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value)

const isRecord = (value: unknown): value is StoredRecord => {
  if (typeof value !== "object" || value === null) return false
  const fields = new Map(Object.entries(value))
  return (
    typeof fields.get("tool") === "string" &&
    typeof fields.get("timestamp") === "string" &&
    typeof fields.get("ok") === "boolean" &&
    isFiniteNumber(fields.get("responseBytes")) &&
    isFiniteNumber(fields.get("durationMs"))
  )
}

let skipped = 0
const records = readFileSync(path, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .flatMap((line) => {
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) return [{ ...parsed, mode: parsed.mode ?? "full" }]
    } catch {
      // Counted below; a torn last line from a running server is expected.
    }
    skipped += 1
    return []
  })
  .sort((a, b) => a.timestamp.localeCompare(b.timestamp))

const groups = Map.groupBy(records, (record) => record.scenario ?? NO_SCENARIO)

const showMode = records.some((record) => record.mode !== "full")

const summarize = (scenario: string, calls: (StoredRecord & { mode: McpTelemetryLine["mode"] })[]) => {
  const bytes = calls.reduce((sum, call) => sum + call.responseBytes, 0)
  return {
    scenario,
    mode: [...new Set(calls.map((call) => call.mode))].sort().join("+"),
    calls: String(calls.length),
    errors: String(calls.filter((call) => !call.ok).length),
    kb: (bytes / 1024).toFixed(1),
    tokens: String(Math.ceil(bytes / 4)),
    ms: String(Math.round(calls.reduce((sum, call) => sum + call.durationMs, 0))),
    sequence: calls
      .map((call) => (call.ok ? call.tool : `${call.tool}!${call.errorCode ?? "ERROR"}`))
      .join(" > "),
  }
}

const rows = [...groups].map(([scenario, calls]) => summarize(scenario, calls))
if (groups.size > 1) rows.push(summarize("TOTAL", records))

const columns = [
  { key: "scenario", label: "scenario", align: "left" },
  ...(showMode ? [{ key: "mode", label: "mode", align: "left" } as const] : []),
  { key: "calls", label: "calls", align: "right" },
  { key: "errors", label: "errors", align: "right" },
  { key: "kb", label: "resp KB", align: "right" },
  { key: "tokens", label: "~tokens", align: "right" },
  { key: "ms", label: "total ms", align: "right" },
  { key: "sequence", label: "tool sequence", align: "left" },
] as const satisfies { key: keyof ReturnType<typeof summarize>; label: string; align: "left" | "right" }[]

const widths = columns.map((column) =>
  Math.max(column.label.length, ...rows.map((row) => row[column.key].length))
)
const format = (cells: (row: (typeof columns)[number]) => string) =>
  columns
    .map((column, index) => {
      const cell = cells(column)
      if (column.key === "sequence") return cell
      return column.align === "right" ? cell.padStart(widths[index]!) : cell.padEnd(widths[index]!)
    })
    .join("  ")

console.log(`${records.length} tool calls from ${path}${skipped ? ` (${skipped} unreadable lines skipped)` : ""}\n`)
console.log(format((column) => column.label))
console.log(format((column) => "-".repeat(widths[columns.indexOf(column)]!)))
for (const row of rows) console.log(format((column) => row[column.key]))

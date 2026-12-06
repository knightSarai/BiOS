import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { betterAuth } from "better-auth"
import type { AuthUser } from "@knight-os/auth"
import { buildAuthOptions } from "@knight-os/auth"
import { findUserById } from "@knight-os/auth/data-access"
import { MAX_MCP_REQUEST_BYTES } from "@knight-os/mcp"
import { createAuthDb } from "@knight-os/auth/db"
import { migrateAuthDb } from "@knight-os/auth/db/migrate"
import {
  createMcpApiKey,
  revokeMcpApiKey,
  verifyMcpApiKey,
  type McpKeyScopeInput,
} from "@knight-os/auth/services"
import { now, toLocalDate, formatCivilDate } from "@knight-os/core/datetime"
import { createArea, createUseCaseContext } from "@knight-os/data"
import { getAppDb } from "#db"
import { createWorkspaceRegistry, type WorkspaceLease } from "#db/workspace-registry"
import { WorkspaceSettingsRepository } from "#data-access/workspace-settings"
import {
  handleWorkspaceMcpRequest,
  type McpTelemetryRecord,
  type WorkspaceMcpDeps,
} from "./index"

type Json = Record<string, unknown>

const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseJson = (text: string): Json => {
  const parsed: unknown = JSON.parse(text)
  if (!isJson(parsed)) throw new Error(`Expected a JSON object, got ${text}`)
  return parsed
}

const rows = (value: unknown): Json[] => {
  if (!Array.isArray(value)) throw new Error(`Expected an array, got ${JSON.stringify(value)}`)
  return value.map((each) => {
    if (!isJson(each)) throw new Error(`Expected an object, got ${JSON.stringify(each)}`)
    return each
  })
}

const at = (value: unknown, ...path: string[]): unknown => {
  let current = value
  for (const key of path) {
    if (!isJson(current)) return undefined
    current = current[key]
  }
  return current
}

const str = (value: unknown) => {
  if (typeof value !== "string") throw new Error(`Expected a string, got ${JSON.stringify(value)}`)
  return value
}

const bodyOf = async (response: Response) => parseJson(await response.text())

const telemetryLines = () =>
  readFileSync(telemetryPath, "utf8")
    .trim()
    .split("\n")
    .map(parseJson)

const ENDPOINT = "http://localhost:3000/api/mcp"
const TIMEZONE = "Pacific/Kiritimati"

const root = mkdtempSync(join(tmpdir(), "knight-os-mcp-http-"))
const authPath = join(root, "auth.db")
await migrateAuthDb(authPath)
const authDb = createAuthDb({ localPath: authPath })
const authInstance = betterAuth(buildAuthOptions(authDb))
const keyDeps = { authInstance, database: authDb }
const registry = createWorkspaceRegistry({ dataDir: join(root, "workspaces") })
const telemetryPath = join(root, "logs", "nested", "telemetry.jsonl")

let activeLeases = 0
const countingRegistry = {
  acquire: async (workspaceId: string): Promise<WorkspaceLease> => {
    const lease = await registry.acquire(workspaceId)
    activeLeases += 1
    let released = false
    return {
      database: lease.database,
      release: () => {
        if (released) return
        released = true
        activeLeases -= 1
        lease.release()
      },
    }
  },
}

const telemetry: McpTelemetryRecord[] = []

const deps: WorkspaceMcpDeps = {
  verifyKey: (key) => verifyMcpApiKey(key, keyDeps),
  registry: countingRegistry,
  appBaseUrl: "https://bios.example",
  allowedOrigins: "https://agent.example",
  telemetryPath,
  onTelemetry: (record) => {
    telemetry.push(record)
  },
}

let user: AuthUser
let workspaceId: string
let fitnessId: string
let fullKey: string
const clients: Client[] = []

const mint = async (name: string, scope: Omit<McpKeyScopeInput, "workspaceId">) =>
  createMcpApiKey({ userId: user.id, name, scope: { workspaceId, ...scope } }, keyDeps)

const TOOLS_LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })

const post = (
  headers: Record<string, string>,
  endpoint = ENDPOINT,
  body: string = TOOLS_LIST,
  overrides: Partial<WorkspaceMcpDeps> = {}
) =>
  handleWorkspaceMcpRequest(
    new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body,
    }),
    { ...deps, ...overrides }
  )

const toolCount = async (response: Response) => rows(at(await bodyOf(response), "result", "tools")).length

const connect = async (key: string, headers: Record<string, string> = {}, endpoint = ENDPOINT) => {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${key}`, ...headers } },
    fetch: (url, init) => handleWorkspaceMcpRequest(new Request(url, init), deps),
  })
  const client = new Client({ name: "mcp-http-test", version: "1.0.0" })
  await client.connect(transport)
  clients.push(client)
  return client
}

const call = async (client: Client, name: string, args: Json = {}) => {
  const result = await client.callTool({ name, arguments: args })
  const content = (result as { content?: { text?: string }[] }).content ?? []
  const text = content.map((item) => item.text ?? "").join("")
  return { ok: result.isError !== true, data: parseJson(text), text }
}

const ok = async (client: Client, name: string, args: Json = {}) => {
  const result = await call(client, name, args)
  if (!result.ok) throw new Error(`${name} failed: ${result.text}`)
  return result.data
}

beforeAll(async () => {
  const created = await authInstance.api.createUser({
    body: { name: "Knight", email: "knight@example.test", password: "correct-horse-battery" },
  })
  const row = await findUserById(created.user.id, authDb)
  if (!row) throw new Error("User was not stored")
  user = row
  const workspace = await authInstance.api.createOrganization({
    body: { name: "Knight Life", slug: "knight-life", userId: user.id },
  })
  if (!workspace) throw new Error("Workspace was not created")
  workspaceId = workspace.id

  await new WorkspaceSettingsRepository(await getAppDb(), { user }).saveGeneral(workspaceId, {
    timezone: TIMEZONE,
    dateOrder: "DMY",
    dateSeparator: ".",
  })

  const lease = await registry.acquire(workspaceId)
  try {
    const ctx = createUseCaseContext({
      workspaceId,
      db: lease.database.db,
      withTransaction: lease.database.withTransaction,
    })
    fitnessId = (await createArea(ctx, { name: "Fitness", key: "FIT", color: "chart-1" })).id
    await createArea(ctx, { name: "Work", key: "WORK", color: "chart-2" })
  } finally {
    lease.release()
  }

  fullKey = (await mint("Full", { permission: "write", areaIds: "all" })).key
})

afterAll(async () => {
  for (const client of clients) await client.close()
  await registry.closeAll()
  authDb.$client.close()
  rmSync(root, { recursive: true, force: true })
})

describe("/api/mcp auth and origin guards", () => {
  it("rejects a request without a bearer token", async () => {
    const response = await post({})
    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toBe("Bearer")
    expect(await response.json()).toMatchObject({ error: "UNAUTHORIZED" })
  })

  it("rejects a malformed authorization header", async () => {
    const response = await post({ Authorization: `Basic ${fullKey}` })
    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toBe("Bearer")
  })

  it("rejects an unknown token", async () => {
    const response = await post({ Authorization: "Bearer bios_not-a-real-key" })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: "UNAUTHORIZED" })
  })

  it("rejects a revoked token", async () => {
    const revoked = await mint("Revoked", { permission: "read", areaIds: "all" })
    const before = await post({ Authorization: `Bearer ${revoked.key}` })
    expect(before.status).toBe(200)
    await before.body?.cancel()
    expect(activeLeases).toBe(0)
    await revokeMcpApiKey({ userId: user.id, workspaceId, keyId: revoked.id }, keyDeps)
    const response = await post({ Authorization: `Bearer ${revoked.key}` })
    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toBe("Bearer")
  })

  it("rejects a disallowed browser origin before checking the token", async () => {
    const response = await post({ Authorization: `Bearer ${fullKey}`, Origin: "https://evil.example" })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "FORBIDDEN_ORIGIN", message: "Origin not allowed." })
  })

  it("accepts no origin, loopback, the app origin and configured origins", async () => {
    for (const origin of [undefined, "http://localhost:3000", "http://127.0.0.1:5173", "https://bios.example", "https://agent.example"]) {
      const response = await post({
        authorization: `bearer   ${fullKey}  `,
        ...(origin ? { Origin: origin } : {}),
      })
      expect(response.status, origin ?? "no origin").toBe(200)
      expect(await toolCount(response)).toBeGreaterThan(20)
    }
    expect(activeLeases).toBe(0)
  })

  it("rejects a host the app isn't served from, with or without an origin", async () => {
    const rebound = await post({ Authorization: `Bearer ${fullKey}` }, "http://rebind.evil.example/api/mcp")
    expect(rebound.status).toBe(403)
    expect(await rebound.json()).toEqual({ error: "FORBIDDEN_HOST", message: "Host not allowed." })
    const mismatched = await post({ Authorization: `Bearer ${fullKey}`, host: "rebind.evil.example" })
    expect(mismatched.status).toBe(403)
    const appHost = await post({ Authorization: `Bearer ${fullKey}` }, "https://bios.example/api/mcp")
    expect(appHost.status).toBe(200)
    await appHost.body?.cancel()
    const configured = await post(
      { Authorization: `Bearer ${fullKey}` },
      "https://mcp.example/api/mcp",
      TOOLS_LIST,
      { allowedHosts: "mcp.example" }
    )
    expect(configured.status).toBe(200)
    await configured.body?.cancel()
    expect(activeLeases).toBe(0)
  })

  it("refuses loopback origins and hosts in production unless the app is on loopback", async () => {
    const production = { production: true }
    const loopbackOrigin = await post(
      { Authorization: `Bearer ${fullKey}`, Origin: "http://localhost:3000" },
      "https://bios.example/api/mcp",
      TOOLS_LIST,
      production
    )
    expect(loopbackOrigin.status).toBe(403)
    expect(await loopbackOrigin.json()).toMatchObject({ error: "FORBIDDEN_ORIGIN" })
    const loopbackHost = await post({ Authorization: `Bearer ${fullKey}` }, ENDPOINT, TOOLS_LIST, production)
    expect(loopbackHost.status).toBe(403)
    expect(await loopbackHost.json()).toMatchObject({ error: "FORBIDDEN_HOST" })
    const appOrigin = await post(
      { Authorization: `Bearer ${fullKey}`, Origin: "https://bios.example" },
      "https://bios.example/api/mcp",
      TOOLS_LIST,
      production
    )
    expect(appOrigin.status).toBe(200)
    await appOrigin.body?.cancel()
    const localApp = await post(
      { Authorization: `Bearer ${fullKey}`, Origin: "http://127.0.0.1:5173" },
      ENDPOINT,
      TOOLS_LIST,
      { production: true, appBaseUrl: "http://localhost:3000" }
    )
    expect(localApp.status).toBe(200)
    await localApp.body?.cancel()
    expect(activeLeases).toBe(0)
  })

  it("answers CORS preflight for allowed origins and adds CORS headers to responses", async () => {
    const preflight = await handleWorkspaceMcpRequest(
      new Request(ENDPOINT, {
        method: "OPTIONS",
        headers: {
          Origin: "https://agent.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type",
        },
      }),
      deps
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://agent.example")
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST")
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization")
    expect(preflight.headers.get("vary")).toBe("Origin")

    const deniedPreflight = await handleWorkspaceMcpRequest(
      new Request(ENDPOINT, { method: "OPTIONS", headers: { Origin: "https://evil.example" } }),
      deps
    )
    expect(deniedPreflight.status).toBe(403)
    expect(deniedPreflight.headers.get("access-control-allow-origin")).toBeNull()

    const response = await post({ Authorization: `Bearer ${fullKey}`, Origin: "https://agent.example" })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("https://agent.example")
    expect(response.headers.get("vary")).toBe("Origin")
    await response.body?.cancel()
    const unauthorized = await post({ Origin: "https://agent.example" })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get("access-control-allow-origin")).toBe("https://agent.example")
    expect(activeLeases).toBe(0)
  })
})

describe("/api/mcp request bodies", () => {
  it("refuses an oversized body before taking a workspace lease", async () => {
    const declared = await post(
      { Authorization: `Bearer ${fullKey}`, "content-length": String(MAX_MCP_REQUEST_BYTES + 1) },
      ENDPOINT,
      TOOLS_LIST
    )
    expect(declared.status).toBe(413)
    const padded = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(4096) } })
    const streamed = await post({ Authorization: `Bearer ${fullKey}` }, ENDPOINT, padded, { maxRequestBytes: 1024 })
    expect(streamed.status).toBe(413)
    expect(await streamed.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } })
    expect(activeLeases).toBe(0)
  })

  it("refuses JSON-RPC batches and invalid JSON cleanly", async () => {
    const batch = await post(
      { Authorization: `Bearer ${fullKey}` },
      ENDPOINT,
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
      ])
    )
    expect(batch.status).toBe(400)
    expect(await batch.json()).toMatchObject({ error: { code: -32600 } })
    const invalid = await post({ Authorization: `Bearer ${fullKey}` }, ENDPOINT, "{not json")
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { code: -32700 } })
    expect(activeLeases).toBe(0)
  })
})

describe("/api/mcp client round trip", () => {
  it("serves the overview, save_activity and get_activity with workspace settings", async () => {
    const client = await connect(fullKey, { Origin: "http://localhost:3000", "x-mcp-scenario": "round-trip" })
    expect(client.getInstructions()).toContain("get_workspace_overview")

    const me = await ok(client, "get_workspace_overview")
    expect(me.user).toMatchObject({ id: user.id, name: "Knight", email: "knight@example.test" })
    expect(me.workspace).toEqual({
      id: workspaceId,
      name: "Knight Life",
      slug: "knight-life",
      timezone: TIMEZONE,
      today: toLocalDate(now(), TIMEZONE),
    })
    expect(me.scope).toMatchObject({ permission: "write", areas: "all" })
    expect(rows(me.areas).map((area) => area.key).sort()).toEqual(["FIT", "WORK"])

    const saved = await ok(client, "save_activity", { title: "Morning run", area: "Fitness", dueDate: "today" })
    expect(at(saved, "activity", "key")).toBe("FIT-1")
    const today = toLocalDate(now(), TIMEZONE)
    expect(at(saved, "activity", "dueDate")).toBe(today)

    const detail = await ok(client, "get_activity", { activity: "fit-1" })
    expect(at(detail, "activity", "title")).toBe("Morning run")

    const note = await ok(client, "get_or_create_daily_note", { date: "today" })
    expect(note.date).toBe(today)
    expect(at(note, "document", "title")).toBe(formatCivilDate(today, { order: "DMY", separator: "." }))

    expect(activeLeases).toBe(0)
  })

  it("writes one JSONL telemetry line per tool call with the scenario header", async () => {
    const roundTrip = telemetryLines().filter((line) => line.scenario === "round-trip")
    expect(roundTrip.map((line) => line.tool)).toEqual([
      "get_workspace_overview",
      "save_activity",
      "get_activity",
      "get_or_create_daily_note",
    ])
    for (const line of roundTrip) {
      expect(line).toMatchObject({ ok: true, mode: "full", workspaceId, userId: user.id })
      expect(line.responseBytes).toBeGreaterThan(0)
      expect(JSON.stringify(line)).not.toContain(fullKey)
      expect(line).not.toHaveProperty("args")
      expect(line.argKeys).toEqual(expect.any(Array))
    }
    expect(roundTrip[1]?.argKeys).toEqual(["title", "area", "dueDate"])
    expect(telemetry.filter((record) => record.scenario === "round-trip")).toHaveLength(4)
  })

  it("never writes argument values such as note bodies to the telemetry file", async () => {
    const secret = "SECRET-BODY-correct-horse-7781"
    const client = await connect(fullKey, { "x-mcp-scenario": "pii" })
    await ok(client, "save_document", { title: "Private journal", content: `Today I learned ${secret}` })
    await ok(client, "get_or_create_daily_note", { date: "today", append: `Note ${secret}` })
    const raw = readFileSync(telemetryPath, "utf8")
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain("Private journal")
    const pii = telemetryLines().filter((line) => line.scenario === "pii")
    expect(pii.map((line) => [line.tool, line.argKeys])).toEqual([
      ["save_document", ["title", "content"]],
      ["get_or_create_daily_note", ["date", "append"]],
    ])
    expect(activeLeases).toBe(0)
  })

  it("keeps an area-scoped key inside its area over HTTP", async () => {
    const fitnessKey = (
      await mint("Fitness only", { permission: "write", areaIds: [fitnessId] })
    ).key
    const full = await connect(fullKey)
    const work = await ok(full, "save_activity", { title: "Quarterly board report", area: "Work" })
    expect(at(work, "activity", "key")).toBe("WORK-1")

    const fitness = await connect(fitnessKey, { "x-mcp-scenario": "fitness-scope" })
    const names = (await fitness.listTools()).tools.map((tool) => tool.name)
    expect(names).not.toContain("save_activity_type")
    expect(names).not.toContain("get_or_create_daily_note")

    const areas = await ok(fitness, "get_workspace_overview")
    expect(rows(areas.areas).map((area) => area.key)).toEqual(["FIT"])
    const listed = rows((await ok(fitness, "list_activities", { includeDone: true })).items)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every((item) => item.area === "Fitness")).toBe(true)

    const denied = await call(fitness, "get_activity", { activity: "WORK-1" })
    expect(denied.ok).toBe(false)
    expect(denied.data.error).toBe("ACTIVITY_NOT_FOUND")
    expect(denied.text).not.toContain("Quarterly")

    const intoWork = await call(fitness, "save_activity", { title: "Sneak in", area: "Work" })
    expect(intoWork.data.error).toBe("AREA_NOT_FOUND")
    expect(activeLeases).toBe(0)
  })
})

describe("/api/mcp?mode=compact", () => {
  it("lists the core tools and meta-tools, and logs the dispatched tool with its mode", async () => {
    const client = await connect(fullKey, { "x-mcp-scenario": "compact-http" }, `${ENDPOINT}?mode=compact`)
    expect(client.getInstructions()).toContain("bios_describe")
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    expect(names).toEqual([
      "get_workspace_overview",
      "list_activities",
      "save_activity",
      "control_timer",
      "get_or_create_daily_note",
      "get_document",
      "bios_describe",
      "bios_read",
      "bios_write",
    ])
    const index = await ok(client, "bios_describe")
    expect(rows(at(index, "domains", "goals")).map((tool) => tool.name)).toContain("list_goals")
    const schema = await ok(client, "bios_read", { tool: "get_activity_schema" })
    expect(schema.types).toBeDefined()

    const lines = telemetryLines().filter((line) => line.scenario === "compact-http")
    expect(lines.map((line) => [line.tool, line.mode])).toEqual([
      ["bios_describe", "compact"],
      ["get_activity_schema", "compact"],
    ])
    expect(activeLeases).toBe(0)
  })

  it("rejects an unknown mode before checking the token", async () => {
    const response = await post({}, `${ENDPOINT}?mode=bogus`)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "INVALID_MODE", message: 'mode must be "full" or "compact".' })
    const full = await post({ Authorization: `Bearer ${fullKey}` }, `${ENDPOINT}?mode=full`)
    expect(await toolCount(full)).toBeGreaterThan(20)

    expect(activeLeases).toBe(0)
  })
})

describe("/api/mcp deadlines and leases", () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  const tracked = () => {
    const events: string[] = []
    const trackingRegistry = {
      acquire: async (id: string): Promise<WorkspaceLease> => {
        const lease = await countingRegistry.acquire(id)
        events.push("acquire")
        return {
          database: lease.database,
          release: () => {
            events.push("release")
            lease.release()
          },
        }
      },
    }
    const slowTelemetry = async () => {
      await settle(150)
      events.push("tool settled")
    }
    return { events, trackingRegistry, slowTelemetry }
  }

  const TOOL_CALL = JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "get_workspace_overview", arguments: {} },
  })

  it("times out a body that never finishes uploading, without taking a lease", async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",')),
      cancel: () => {
        cancelled = true
      },
    })
    const { events, trackingRegistry } = tracked()
    const response = await handleWorkspaceMcpRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${fullKey}` },
        body,
        duplex: "half",
      }),
      { ...deps, registry: trackingRegistry, timeoutMs: 100 }
    )
    expect(response.status).toBe(504)
    expect(await response.json()).toMatchObject({ error: { code: -32001, message: "The request took too long." } })
    expect(cancelled).toBe(true)
    expect(events).toEqual([])
    expect(activeLeases).toBe(0)
  })

  it("waits for a tool past the deadline, then releases the lease once and says it completed", async () => {
    const { events, trackingRegistry, slowTelemetry } = tracked()
    const response = await post({ Authorization: `Bearer ${fullKey}` }, ENDPOINT, TOOL_CALL, {
      registry: trackingRegistry,
      onTelemetry: slowTelemetry,
      timeoutMs: 50,
    })
    expect(response.status).toBe(504)
    const error = str(at(await bodyOf(response), "error", "message"))
    expect(error).toContain("the tool call completed")
    expect(error).not.toContain("may have")
    expect(error).not.toContain("Re-read")
    expect(events).toEqual(["acquire", "tool settled", "release"])
    expect(activeLeases).toBe(0)
  })

  it("never dispatches a tool once the deadline passed while the lease was being taken", async () => {
    const { events, trackingRegistry } = tracked()
    const slowRegistry = {
      acquire: async (id: string) => {
        await settle(150)
        return trackingRegistry.acquire(id)
      },
    }
    const ran: string[] = []
    const response = await post({ Authorization: `Bearer ${fullKey}` }, ENDPOINT, TOOL_CALL, {
      registry: slowRegistry,
      onTelemetry: (record) => {
        ran.push(record.tool)
      },
      timeoutMs: 50,
    })
    expect(response.status).toBe(504)
    expect(at(await bodyOf(response), "error", "message")).toBe("The request took too long.")
    expect(ran).toEqual([])
    expect(events).toEqual(["acquire", "release"])
    expect(activeLeases).toBe(0)
  })

  it("releases the lease once the tool settles when the client goes away", async () => {
    const { events, trackingRegistry, slowTelemetry } = tracked()
    const controller = new AbortController()
    const pending = handleWorkspaceMcpRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${fullKey}`,
        },
        body: TOOL_CALL,
        signal: controller.signal,
      }),
      { ...deps, registry: trackingRegistry, onTelemetry: slowTelemetry }
    )
    while (!events.includes("acquire")) await settle(5)
    await settle(20)
    controller.abort()
    const response = await pending
    expect(response.status).toBe(400)
    expect(events).toEqual(["acquire", "tool settled", "release"])
    expect(activeLeases).toBe(0)
  })
})

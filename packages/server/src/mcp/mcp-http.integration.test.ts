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

type Json = Record<string, any>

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
  findUser: (id) => findUserById(id, authDb),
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

const post = (headers: Record<string, string>, endpoint = ENDPOINT) =>
  handleWorkspaceMcpRequest(
    new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    deps
  )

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
  return { ok: result.isError !== true, data: JSON.parse(text) as Json, text }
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
      const body = (await response.json()) as Json
      expect(body.result.tools.length).toBeGreaterThan(20)
    }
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
    expect(me.areas.map((area: Json) => area.key).sort()).toEqual(["FIT", "WORK"])

    const saved = await ok(client, "save_activity", { title: "Morning run", area: "Fitness", dueDate: "today" })
    expect(saved.activity.key).toBe("FIT-1")
    const today = toLocalDate(now(), TIMEZONE)
    expect(saved.activity.dueDate).toBe(today)

    const detail = await ok(client, "get_activity", { activity: "fit-1" })
    expect(detail.activity.title).toBe("Morning run")

    const note = await ok(client, "get_or_create_daily_note", { date: "today" })
    expect(note.date).toBe(today)
    expect(note.document.title).toBe(formatCivilDate(today, { order: "DMY", separator: "." }))

    expect(activeLeases).toBe(0)
  })

  it("writes one JSONL telemetry line per tool call with the scenario header", async () => {
    const lines = readFileSync(telemetryPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Json)
    const roundTrip = lines.filter((line) => line.scenario === "round-trip")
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
    }
    expect(telemetry.filter((record) => record.scenario === "round-trip")).toHaveLength(4)
  })

  it("keeps an area-scoped key inside its area over HTTP", async () => {
    const fitnessKey = (
      await mint("Fitness only", { permission: "write", areaIds: [fitnessId] })
    ).key
    const full = await connect(fullKey)
    const work = await ok(full, "save_activity", { title: "Quarterly board report", area: "Work" })
    expect(work.activity.key).toBe("WORK-1")

    const fitness = await connect(fitnessKey, { "x-mcp-scenario": "fitness-scope" })
    const names = (await fitness.listTools()).tools.map((tool) => tool.name)
    expect(names).not.toContain("save_activity_type")
    expect(names).not.toContain("get_or_create_daily_note")

    const areas = await ok(fitness, "get_workspace_overview")
    expect(areas.areas.map((area: Json) => area.key)).toEqual(["FIT"])
    const listed = await ok(fitness, "list_activities", { includeDone: true })
    expect(listed.items.length).toBeGreaterThan(0)
    expect(listed.items.every((item: Json) => item.area === "Fitness")).toBe(true)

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
    expect(index.domains.goals.map((tool: Json) => tool.name)).toContain("list_goals")
    const schema = await ok(client, "bios_read", { tool: "get_activity_schema" })
    expect(schema.types).toBeDefined()

    const lines = readFileSync(telemetryPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Json)
      .filter((line) => line.scenario === "compact-http")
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
    expect(((await full.json()) as Json).result.tools.length).toBeGreaterThan(20)
    expect(activeLeases).toBe(0)
  })
})

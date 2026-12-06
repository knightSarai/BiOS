import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { now, parseUtc, utcPlusSeconds } from "@knight-os/core/datetime"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { NormalizedMcpKeyScope } from "@knight-os/auth/services"
import * as Y from "yjs"
import {
  base64ToBytes,
  createActivities,
  createActivityType,
  createArea,
  createUseCaseContext,
  deleteArea,
  deleteFolder,
  hydrateActivities,
  isSameOrInside,
  indexFolders,
  loadContent,
  moveActivityToArea,
  moveFolder,
  ownerFolderId,
  ownerKeyOf,
  planAreaDeletion,
  restoreDocument,
  type UseCaseContext,
} from "@knight-os/data"
import { openDataCaller } from "@knight-os/data/testing"
import { drawingOf, readShapes, shapeSchema } from "@knight-os/drawing"
import { DOCUMENT_FRAGMENT } from "@knight-os/editor-core"
import { createBiosMcpServer, handleMcpHttpRequest, type McpServerContext, type McpTelemetryEvent } from "./index"

const WORKSPACE_ID = "ws-mcp"

const fullScope: NormalizedMcpKeyScope = {
  workspaceId: WORKSPACE_ID,
  permission: "write",
  areaIds: "all",
  includeGoals: true,
  includeDailyNotes: true,
  includeNotebook: true,
  manageSchema: true,
}

type Json = Record<string, unknown>

type ToolCall = { ok: boolean; data: Json; text: string }

const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const obj = (value: unknown): Json => {
  if (!isJson(value)) throw new Error(`Expected an object, got ${JSON.stringify(value)}`)
  return value
}

const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`Expected an array, got ${JSON.stringify(value)}`)
  return value
}

const rows = (value: unknown) => list(value).map(obj)

const num = (value: unknown) => {
  if (typeof value !== "number") throw new Error(`Expected a number, got ${JSON.stringify(value)}`)
  return value
}

const str = (value: unknown) => {
  if (typeof value !== "string") throw new Error(`Expected a string, got ${JSON.stringify(value)}`)
  return value
}

const at = (value: unknown, ...path: (string | number)[]): unknown => {
  let current = value
  for (const key of path) {
    if (typeof key === "number" && Array.isArray(current)) current = current[key]
    else if (typeof key === "string" && isJson(current)) current = current[key]
    else return undefined
  }
  return current
}

type Box = { id: string; x: number; y: number; w: number; h: number }

const box = (value: unknown): Box => ({
  id: str(at(value, "id")),
  x: num(at(value, "x")),
  y: num(at(value, "y")),
  w: num(at(value, "w")),
  h: num(at(value, "h")),
})

const point = (value: unknown) => list(value).map(num)

const boxesById = (shapes: unknown) =>
  new Map(rows(shapes).filter((shape) => shape.h !== undefined).map((shape) => [str(shape.id), box(shape)]))

let close: () => void
let useCaseContext: UseCaseContext
let fitnessId: string
let workId: string
const telemetry: McpTelemetryEvent[] = []
const clients: Client[] = []

const contextFor = (
  scope: NormalizedMcpKeyScope,
  overrides: Partial<McpServerContext> = {}
): McpServerContext => ({
  user: { id: "user-1", name: "Knight", email: null },
  workspace: { id: WORKSPACE_ID, name: "Knight", slug: "knight" },
  role: "owner",
  scope,
  useCaseContext,
  appBaseUrl: "https://bios.test",
  getDailyNoteFormat: async () => ({ dateOrder: "YMD", dateSeparator: "-" }),
  keyId: "key-1",
  confirmationSecret: "test-confirmation-secret",
  onTelemetry: (event) => {
    telemetry.push(event)
  },
  ...overrides,
})

const connect = async (
  scope: NormalizedMcpKeyScope = fullScope,
  overrides: Partial<McpServerContext> = {}
) => {
  const server = createBiosMcpServer(contextFor(scope, overrides))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "mcp-test", version: "1.0.0" })
  await client.connect(clientTransport)
  clients.push(client)
  return client
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? []
  return content.map((item) => item.text ?? "").join("")
}

const parseData = (text: string): Json => {
  try {
    const parsed: unknown = JSON.parse(text)
    return isJson(parsed) ? parsed : { value: parsed }
  } catch {
    return { message: text }
  }
}

const call = async (client: Client, name: string, args: Json = {}): Promise<ToolCall> => {
  const result = await client.callTool({ name, arguments: args })
  const text = textOf(result)
  return { ok: result.isError !== true, data: parseData(text), text }
}

const ok = async (client: Client, name: string, args: Json = {}) => {
  const result = await call(client, name, args)
  if (!result.ok) throw new Error(`${name} failed: ${result.text}`)
  return result.data
}

const byteLength = (text: string) => new TextEncoder().encode(text).length

// Liang-Barsky clip of the segment against the box.
const segmentHitsBox = (start: number[], end: number[], box: Box) => {
  const [x1 = 0, y1 = 0] = start
  const [x2 = 0, y2 = 0] = end
  const dx = x2 - x1
  const dy = y2 - y1
  let low = 0
  let high = 1
  const edges: [number, number][] = [
    [-dx, x1 - box.x],
    [dx, box.x + box.w - x1],
    [-dy, y1 - box.y],
    [dy, box.y + box.h - y1],
  ]
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) low = Math.max(low, t)
    else high = Math.min(high, t)
    if (low > high) return false
  }
  return true
}

const activitiesNamed = async (title: string) =>
  hydrateActivities(
    useCaseContext.repos,
    (await useCaseContext.repos.activities.list()).filter((row) => row.title === title)
  )

beforeAll(async () => {
  const { handle } = await openDataCaller()
  close = handle.close
  useCaseContext = createUseCaseContext({
    workspaceId: WORKSPACE_ID,
    db: handle.db,
    withTransaction: handle.withTransaction,
  })
  fitnessId = (await createArea(useCaseContext, { name: "Fitness", key: "FIT", color: "chart-1" })).id
  workId = (await createArea(useCaseContext, { name: "Work", key: "WORK", color: "chart-2" })).id
  await createActivityType(useCaseContext, { name: "Workout", color: "chart-3" })
  await createActivityType(useCaseContext, { name: "Task", color: "chart-4" })
  await createActivities(useCaseContext, {
    activities: [{ areaId: workId, title: "Quarterly board report", status: "todo" }],
  })
})

afterAll(async () => {
  for (const client of clients) await client.close()
  close()
})

describe("bios MCP server", () => {
  let full: Client
  let workoutKey: string
  let copyKey: string

  beforeAll(async () => {
    full = await connect()
  })

  it("orients the agent with the workspace overview", async () => {
    const overview = await ok(full, "get_workspace_overview")
    expect(overview.user).toEqual({ id: "user-1", name: "Knight" })
    expect(overview.workspace).toEqual({
      id: WORKSPACE_ID,
      name: "Knight",
      slug: "knight",
      timezone: "UTC",
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    })
    expect(overview.scope).toMatchObject({ permission: "write", areas: "all", manageSchema: true })
    expect(rows(overview.areas).map((area) => area.key).sort()).toEqual(["FIT", "WORK"])
    expect(rows(overview.activityTypes).map((type) => type.name).sort()).toEqual(["Task", "Workout"])
    expect(overview.activeTimer).toEqual({ active: false })
  })

  it("asks instead of inventing a type when 'Book' doesn't exist", async () => {
    const before = (await useCaseContext.repos.activityTypes.list()).length
    const result = await call(full, "save_activity", {
      title: "Read Atomic Habits",
      area: "Fitness",
      type: "Book",
    })
    expect(result.ok).toBe(false)
    expect(result.data.error).toBe("ACTIVITY_TYPE_NOT_FOUND")
    expect(result.data.requested).toBe("Book")
    expect(rows(result.data.availableTypes).map((type) => type.name).sort()).toEqual(["Task", "Workout"])
    expect(result.data.nextStep).toContain("Ask the user")
    expect((await useCaseContext.repos.activityTypes.list()).length).toBe(before)
    expect(await activitiesNamed("Read Atomic Habits")).toHaveLength(0)
  })

  it("creates custom fields and a 3-exercise push workout with rest gaps in one call", async () => {
    await ok(full, "save_activity_field", { name: "RPE", kind: "rating", linkTypes: ["Workout"] })
    await ok(full, "save_activity_field", { name: "Weight", kind: "number", linkTypes: ["Workout"] })
    await ok(full, "save_activity_field", {
      name: "Split",
      kind: "choice",
      options: { set: ["Push", "Pull", "Legs"] },
      linkTypes: ["workout"],
    })
    const types = await ok(full, "get_activity_schema")
    expect(rows(types.fields).map((field) => field.name).sort()).toEqual(["RPE", "Split", "Weight"])
    expect(rows(types.fields).find((field) => field.name === "Split")).toMatchObject({
      kind: "choice",
      options: ["Push", "Pull", "Legs"],
      types: ["Workout"],
    })
    const workout = rows(types.types).find((type) => type.name === "Workout")
    expect(rows(workout?.fields).map((field) => field.name)).toEqual(["RPE", "Weight", "Split"])

    const exercise = (title: string, weight: number) => ({
      title,
      type: "Workout",
      fields: { Weight: weight, RPE: 4 },
      series: { repeat: 3, gap: { title: "Rest", durationSeconds: 60 } },
    })
    const saved = await ok(full, "save_activity", {
      title: "Push Day",
      area: "fit",
      type: "Workout",
      fields: { Split: "push" },
      children: [exercise("Bench Press", 60), exercise("Overhead Press", 40), exercise("Dips", 0)],
      content: "Warm up with **band pull-aparts**.",
    })
    workoutKey = str(at(saved, "activity", "key"))
    expect(workoutKey).toBe("FIT-1")
    expect(at(saved, "activity", "fields")).toEqual({ Split: "Push" })
    expect(saved.created).toHaveLength(3 + 3 * 5)
    expect(at(saved, "created", 0, "title")).toBe("Bench Press")
    const numbers = rows(saved.created).map((each) => Number(str(each.key).split("-")[1]))
    expect(numbers).toEqual(numbers.toSorted((a, b) => a - b))

    const rest = await activitiesNamed("Rest")
    expect(rest).toHaveLength(6)
    expect(rest.every((row) => row.timer?.mode === "down" && row.timer.seconds === 60)).toBe(true)
    const [benchHolder] = await activitiesNamed("Bench Press")
    expect(benchHolder?.series).toBe(true)
    const benchSets = await activitiesNamed("Bench Press 2")
    const weight = (await useCaseContext.repos.activityFields.list()).find((field) => field.name === "Weight")!
    expect(benchSets[0]?.fields[weight.id]).toBe(60)

    const detail = await ok(full, "get_activity", { activity: "fit-1" })
    expect(detail.content).toContain("**band pull-aparts**")
    expect(detail.contentHead).toBeTruthy()
    expect(rows(detail.subActivities).map((child) => child.title)).toEqual([
      "Bench Press",
      "Overhead Press",
      "Dips",
    ])
  })

  it("copies the workout to today and bumps the bench press weight in one call", async () => {
    const copy = await ok(full, "duplicate_activity", {
      activity: workoutKey,
      dueDate: "today",
      childOverrides: [{ matchTitle: "bench press", fields: { Weight: 65 } }],
    })
    copyKey = str(at(copy, "activity", "key"))
    expect(copyKey).not.toBe(workoutKey)
    expect(at(copy, "activity", "dueDate")).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(at(copy, "activity", "fields")).toEqual({ Split: "Push" })

    const weight = (await useCaseContext.repos.activityFields.list()).find((field) => field.name === "Weight")!
    const sets = await activitiesNamed("Bench Press 1")
    const weights = sets.map((row) => row.fields[weight.id]).sort()
    expect(weights).toEqual([60, 65])
    const overhead = await activitiesNamed("Overhead Press 1")
    expect(overhead.map((row) => row.fields[weight.id])).toEqual([40, 40])

    const missing = await call(full, "duplicate_activity", {
      activity: workoutKey,
      childOverrides: [{ matchTitle: "Squat", fields: { Weight: 100 } }],
    })
    expect(missing.data.error).toBe("CHILD_NOT_FOUND")
    expect(await activitiesNamed("Push Day")).toHaveLength(2)
  })

  it("runs the timer, completes with recorded time, logs manual time and summarizes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const started = await ok(full, "control_timer", { activity: copyKey, action: "play" })
      expect(started.phase).toBe("running")
      expect(at(started, "current", "title")).toBe("Bench Press 1")
      expect(at(started, "upcoming", 0, "title")).toBe("Rest")

      const active = await ok(full, "get_routine_state")
      expect(active.active).toBe(true)
      expect(active.root).toMatchObject({ title: "Push Day", key: copyKey })
      expect(at(active, "current", "key")).toMatch(/^FIT-\d+$/)
      expect(rows(active.upcoming).every((step) => /^FIT-\d+$/.test(str(step.key)))).toBe(true)
      const tree = await ok(full, "get_routine_state", { activity: copyKey })
      expect(at(tree, "tree", "key")).toBe(copyKey)
      expect(rows(at(tree, "tree", "children")).every((child) => /^FIT-\d+$/.test(str(child.key)))).toBe(true)

      vi.setSystemTime(utcPlusSeconds(120))
      const next = await ok(full, "control_timer", { activity: copyKey, action: "next" })
      expect(at(next, "current", "title")).toBe("Rest")
      expect(at(next, "current", "timer")).toBe("countdown 60s")

      const paused = await ok(full, "control_timer", { activity: copyKey, action: "pause" })
      expect(paused.phase).toBe("paused")

      const done = await ok(full, "complete_activity", { activity: copyKey, recordTime: true })
      expect(at(done, "activity", "status")).toBe("done")
      expect(done.recordedMinutes).toBeGreaterThanOrEqual(2)
      expect(done.recordedMinutes).toBeLessThan(2.5)
    } finally {
      vi.useRealTimers()
    }

    const logged = await ok(full, "log_time", {
      sessions: [{ activity: workoutKey, durationMinutes: 45, endedAt: "-PT1H" }],
    })
    expect(at(logged, "logged", 0, "minutes")).toBe(45)

    const summary = await ok(full, "summarize_time", { from: "-P7D", groupBy: "area" })
    const fitness = rows(summary.groups).find((group) => group.label === "Fitness")
    expect(fitness?.minutes).toBeGreaterThanOrEqual(45)
    expect(summary.totalMinutes).toBeGreaterThanOrEqual(45)
  })

  it("captures daily notes and edits bodies safely around drawings", async () => {
    const note = await ok(full, "get_or_create_daily_note", { date: "today", append: "- Felt strong on bench" })
    expect(note.content).toContain("Felt strong on bench")
    expect(at(note, "document", "path")).toMatch(/^Journal \/ Daily \/ \d{4} \/ \w{3}$/)
    const again = await ok(full, "get_or_create_daily_note", { date: "today" })
    expect(at(again, "document", "id")).toBe(at(note, "document", "id"))

    const created = await ok(full, "save_document", {
      title: "Training plan",
      content: 'Intro line\n\n<bios-drawing id="d1" />\n\nOutro line',
    })
    const id = str(at(created, "document", "id"))
    const read = await ok(full, "get_document", { document: "Training plan" })

    expect(read.content).toContain('<bios-drawing id="d1" />')

    const edited = await ok(full, "save_document", {
      document: id,
      patch: [{ op: "replace", oldText: "Intro line", newText: "Intro edited" }],
      expectedHead: read.contentHead,
    })
    const afterEdit = await ok(full, "get_document", { document: id })
    expect(afterEdit.content).toContain("Intro edited")
    expect(afterEdit.content).toContain('<bios-drawing id="d1" />')
    expect(afterEdit.contentHead).toBe(edited.contentHead)

    const stale = await call(full, "save_document", {
      document: id,
      patch: [{ op: "append", text: "Late line" }],
      expectedHead: read.contentHead,
    })
    expect(stale.data.error).toBe("CONTENT_CONFLICT")
    expect(stale.data.contentHead).toBe(edited.contentHead)
    expect(stale.data.snippet).toContain("Intro edited")

    const blocked = await call(full, "save_document", {
      document: id,
      patch: [{ op: "replace", oldText: '<bios-drawing id="d1" />', newText: "" }],
    })
    expect(blocked.data.error).toBe("RICH_CONTENT_DELETION_BLOCKED")
    expect((await ok(full, "get_document", { document: id })).content).toContain("bios-drawing")

    await ok(full, "save_document", {
      document: id,
      patch: [{ op: "replace", oldText: '<bios-drawing id="d1" />', newText: "" }],
      allowDeletingRichBlocks: true,
    })
    expect((await ok(full, "get_document", { document: id })).content).not.toContain("bios-drawing")
  })

  it("refuses permanent deletes until confirmed", async () => {
    await ok(full, "save_activity_type", { name: "Temp" })
    await ok(full, "save_activity", { title: "Temp thing", area: "Work", type: "Temp" })

    const blind = await call(full, "delete_permanently", { kind: "activity_type", ref: "Temp", confirm: true })
    expect(blind.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(blind.data.message).toContain("missing, expired or out of date")
    expect((await useCaseContext.repos.activityTypes.list()).some((type) => type.name === "Temp")).toBe(true)

    const refused = await call(full, "delete_permanently", { kind: "activity_type", ref: "Temp" })
    expect(refused.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(at(refused.data, "impact", "activityCount")).toBe(1)
    expect(refused.data.nextStep).toContain("1 activity uses Temp")
    expect(refused.data.nextStep).toContain("confirm: true")
    expect(refused.data.nextStep).toContain("confirmationToken")
    const token = str(refused.data.confirmationToken)
    expect((await useCaseContext.repos.activityTypes.list()).some((type) => type.name === "Temp")).toBe(true)

    const forged = await call(full, "delete_permanently", {
      kind: "activity_type",
      ref: "Temp",
      confirm: true,
      confirmationToken: `${token.split(".")[0]}.forged`,
    })
    expect(forged.data.error).toBe("CONFIRMATION_REQUIRED")
    const otherKey = await connect(fullScope, { keyId: "key-2" })
    expect(
      (await call(otherKey, "delete_permanently", { kind: "activity_type", ref: "Temp", confirm: true, confirmationToken: token }))
        .data.error
    ).toBe("CONFIRMATION_REQUIRED")

    await ok(full, "save_activity", { title: "Temp thing two", area: "Work", type: "Temp" })
    const changed = await call(full, "delete_permanently", {
      kind: "activity_type",
      ref: "Temp",
      confirm: true,
      confirmationToken: token,
    })
    expect(changed.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(at(changed.data, "impact", "activityCount")).toBe(2)
    expect((await useCaseContext.repos.activityTypes.list()).some((type) => type.name === "Temp")).toBe(true)

    await ok(full, "delete_permanently", {
      kind: "activity_type",
      ref: "Temp",
      confirm: true,
      confirmationToken: str(changed.data.confirmationToken),
    })
    expect((await useCaseContext.repos.activityTypes.list()).some((type) => type.name === "Temp")).toBe(false)
    const [thing] = await activitiesNamed("Temp thing")
    expect(thing?.typeId).toBeNull()

    const noInto = await call(full, "delete_permanently", { kind: "area", ref: "Work" })
    expect(noInto.data.error).toBe("INVALID_ARGUMENTS")
    const areaImpact = await call(full, "delete_permanently", { kind: "area", ref: "Work", intoArea: "Fitness" })
    expect(areaImpact.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(at(areaImpact.data, "impact", "into")).toBe("Fitness")
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key).sort()).toEqual(["FIT", "WORK"])

    await ok(full, "save_activity_field", { name: "Scratch", kind: "text" })
    const scratch = await call(full, "delete_permanently", { kind: "activity_field", ref: "Scratch" })
    expect(scratch.data.error).toBe("CONFIRMATION_REQUIRED")
    await ok(full, "delete_permanently", {
      kind: "activity_field",
      ref: "Scratch",
      confirm: true,
      confirmationToken: str(scratch.data.confirmationToken),
    })
    expect((await useCaseContext.repos.activityFields.list()).some((field) => field.name === "Scratch")).toBe(false)
  })

  it("adds series, moves, deletes and restores activities", async () => {
    const leg = obj((await ok(full, "save_activity", { title: "Leg Day", area: "Fitness", type: "Workout" })).activity)
    await ok(full, "save_activity", { parent: leg.key, title: "Warm-up" })
    const withSeries = await ok(full, "add_activity_series", {
      parent: leg.key,
      title: "Squat",
      repeat: 2,
      gap: { durationSeconds: 90 },
      fields: { Weight: 100 },
    })
    const squat = rows(withSeries.subActivities).find((child) => child.title === "Squat")
    expect(rows(squat?.children).map((child) => child.title)).toEqual(["Squat 1", "1:30", "Squat 2"])

    const moved = await ok(full, "move_activity", { activity: leg.key, area: "Work" })
    expect(at(moved, "activity", "key")).toMatch(/^WORK-/)
    expect((await activitiesNamed("Squat 2"))[0]?.areaId).toBe(workId)
    await ok(full, "move_activity", { activity: at(moved, "activity", "key"), area: "Fitness" })

    const trashed = await ok(full, "trash_item", { kind: "activity", ref: leg.key, action: "delete" })
    expect(trashed).toMatchObject({ deleted: leg.id, kind: "activity" })
    expect((await call(full, "get_activity", { activity: leg.id })).data.error).toBe(
      "ACTIVITY_NOT_FOUND"
    )
    const restored = await ok(full, "trash_item", { kind: "activity", ref: leg.id, action: "restore" })
    expect(at(restored, "activity", "title")).toBe("Leg Day")
  })

  it("trashes and restores goals, documents and folders, and moves documents with save_document", async () => {
    const goalId = at(await ok(full, "save_goal", { title: "Run a marathon" }), "goal", "id")
    await ok(full, "trash_item", { kind: "goal", ref: "Run a marathon", action: "delete" })
    expect((await call(full, "get_goal", { goal: goalId })).data.error).toBe("GOAL_NOT_FOUND")
    expect(at(await ok(full, "trash_item", { kind: "goal", ref: goalId, action: "restore" }), "goal", "title")).toBe(
      "Run a marathon"
    )

    const folderId = at(await ok(full, "manage_folder", { action: "create", name: "Archive" }), "folder", "id")
    const docId = at(await ok(full, "save_document", { title: "Old plan" }), "document", "id")
    const moved = await ok(full, "save_document", { document: docId, folder: "Archive" })
    expect(at(moved, "document", "path")).toBe("Archive")
    expect(moved.movedTo).toBeTruthy()

    await ok(full, "trash_item", { kind: "document", ref: docId, action: "delete" })
    expect((await call(full, "get_document", { document: docId })).data.error).toBe("DOCUMENT_NOT_FOUND")
    await ok(full, "trash_item", { kind: "document", ref: docId, action: "restore" })
    expect(at(await ok(full, "get_document", { document: docId }), "document", "title")).toBe("Old plan")

    await ok(full, "trash_item", { kind: "folder", ref: "Archive", action: "delete" })
    expect((await call(full, "list_documents", { folder: "Archive" })).data.error).toBe("FOLDER_NOT_FOUND")
    const back = await ok(full, "trash_item", { kind: "folder", ref: folderId, action: "restore" })
    expect(at(back, "folder", "name")).toBe("Archive")


    const missing = await call(full, "trash_item", { kind: "goal", ref: "no-such-id", action: "restore" })
    expect(missing.data.error).toBe("GOAL_NOT_FOUND")
  })

  it("rejects unknown argument names instead of dropping them", async () => {
    const before = (await useCaseContext.repos.activityFields.list()).length
    const result = await call(full, "save_activity_field", { name: "Tempo", kind: "text", types: ["Workout"] })
    expect(result.ok).toBe(false)
    expect(result.data.error).toBe("INVALID_ARGUMENTS")
    expect(result.data.message).toContain("types")
    expect(result.data.nextStep).toContain("Unknown keys")
    expect(result.data.allowedKeys).toEqual(["field", "name", "kind", "options", "linkTypes", "unlinkTypes"])
    expect(result.data.nextStep).toContain("Allowed arguments: field, name, kind, options, linkTypes, unlinkTypes.")

    const badKind = await call(full, "delete_permanently", { kind: "activityType", ref: "Workout" })
    expect(badKind.data.error).toBe("INVALID_ARGUMENTS")
    expect(badKind.data.allowedValues).toEqual({ kind: ["area", "activity_type", "activity_field"] })
    expect(badKind.data.nextStep).toContain("Allowed values for kind: area, activity_type, activity_field.")
    expect(badKind.data).not.toHaveProperty("allowedKeys")
    expect((await useCaseContext.repos.activityFields.list()).length).toBe(before)

    const nested = await call(full, "save_activity", {
      title: "Nested typo",
      area: "Fitness",
      children: [{ title: "Step", fieldz: { Weight: 1 } }],
    })
    expect(nested.data.error).toBe("INVALID_ARGUMENTS")
    expect(await activitiesNamed("Nested typo")).toHaveLength(0)

    const event = telemetry.find((each) => each.tool === "save_activity_field" && each.args.types !== undefined)
    expect(event).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS", args: { name: "Tempo" } })
    expect(event!.responseBytes).toBeGreaterThan(0)
  })

  it("tells the model which field a patch op is missing", async () => {
    const docId = at(await ok(full, "save_document", { title: "Patch target", content: "Alpha" }), "document", "id")
    const missing = await call(full, "save_document", {
      document: docId,
      patch: [{ op: "replace", oldText: "Alpha" }],
    })
    expect(missing.data.error).toBe("CONTENT_PATCH_FAILED")
    expect(missing.data.message).toContain("needs newText")
    expect(missing.data.nextStep).toContain("oldText, newText")
    const stray = await call(full, "save_document", {
      document: docId,
      patch: [{ op: "append", text: "Beta", anchor: "Alpha" }],
    })
    expect(stray.data.error).toBe("CONTENT_PATCH_FAILED")
    expect(stray.data.message).toContain("doesn't take anchor")
    await ok(full, "save_document", { document: docId, patch: [{ op: "append", text: "Beta" }] })
    expect((await ok(full, "get_document", { document: docId })).content).toBe("Alpha\n\nBeta")
  })

  it("logs time given RFC 3339 offsets and workspace-local times", async () => {
    const offset = await ok(full, "log_time", {
      sessions: [{ activity: workoutKey, startedAt: "2026-12-05T09:30:00+10:00", durationMinutes: 30 }],
    })
    expect(at(offset, "logged", 0)).toMatchObject({ startedAt: "2026-12-04T23:30:00.000Z", endedAt: "2026-12-05T00:00:00.000Z" })

    const sydney = await connect(fullScope, { timezone: "Australia/Sydney" })
    expect(at(await ok(sydney, "get_workspace_overview"), "workspace", "timezone")).toBe("Australia/Sydney")
    const local = await ok(sydney, "log_time", {
      sessions: [{ activity: workoutKey, startedAt: "2026-12-05T09:30", endedAt: "2026-12-05T10:15:30" }],
    })
    expect(at(local, "logged", 0)).toMatchObject({ startedAt: "2026-12-04T22:30:00.000Z", endedAt: "2026-12-04T23:15:30.000Z" })

    const bad = await call(full, "log_time", {
      sessions: [{ activity: workoutKey, startedAt: "2026-12-05T09:30:00+25:00", durationMinutes: 5 }],
    })
    expect(bad.data.error).toBe("INVALID_TIME")
    expect(bad.data.nextStep).toContain("+10:00")
  })

  it("returns lean list rows by default, tables on request, and the rest through fields", async () => {
    const lean = await ok(full, "list_activities", { includeDone: true, limit: 5 })
    const leanItems = rows(lean.items)
    expect(leanItems.length).toBeGreaterThan(1)
    for (const item of leanItems) {
      for (const omitted of ["url", "areaId", "typeId", "goalId", "updatedAt"]) expect(item).not.toHaveProperty(omitted)
      expect(item).toMatchObject({ id: expect.any(String), key: expect.any(String), title: expect.any(String), area: expect.any(String) })
    }
    const wide = await ok(full, "list_activities", { includeDone: true, limit: 5, fields: ["url", "areaId"] })
    const [firstWide] = rows(wide.items)
    expect(firstWide?.url).toBe(`https://bios.test/knight/activities/${str(firstWide?.id)}`)
    expect(Object.keys(obj(firstWide)).sort()).toEqual(["areaId", "id", "key", "url"])
    const detail = await ok(full, "get_activity", { activity: leanItems[0]?.key, includeContent: false })
    expect(detail.activity).toMatchObject({ url: expect.any(String), areaId: expect.any(String), updatedAt: expect.any(String) })

    const table = await ok(full, "list_activities", { includeDone: true, limit: 5, compact: true })
    expect(table).not.toHaveProperty("items")
    const columns = list(table.columns)
    expect(columns.slice(0, 3)).toEqual(["key", "title", "status"])
    expect(columns).not.toContain("id")
    expect(columns).not.toContain("url")
    expect(table.rows).toHaveLength(leanItems.length)
    expect(table.total).toBe(lean.total)
    expect(table.nextCursor).toBe(lean.nextCursor)
    expect(list(table.rows).map((row) => list(row)[columns.indexOf("key")])).toEqual(
      leanItems.map((item) => item.key)
    )
    expect(byteLength(JSON.stringify(table))).toBeLessThan(byteLength(JSON.stringify(lean)))

    const entries = await ok(full, "list_time_entries", { from: "-P30D" })
    const entryRows = rows(entries.entries)
    expect(entryRows.length).toBeGreaterThan(0)
    expect(entryRows[0]).not.toHaveProperty("activityId")
    expect(entryRows[0]).toMatchObject({ id: expect.any(String), activity: expect.any(String), minutes: expect.any(Number) })
    const entryTable = await ok(full, "list_time_entries", { from: "-P30D", compact: true })
    expect(entryTable).not.toHaveProperty("entries")
    expect(entryTable.columns).toEqual(expect.arrayContaining(["id", "activity", "startedAt", "minutes"]))
    expect(entryTable.rows).toHaveLength(entryRows.length)
    expect(entryTable.total).toBe(entries.total)

    const goals = rows((await ok(full, "list_goals")).items)
    expect(goals.length).toBeGreaterThan(0)
    expect(goals[0]).not.toHaveProperty("url")
    expect(at(await ok(full, "list_goals", { fields: ["url"] }), "items", 0, "url")).toContain("/goals/")
    const documents = await ok(full, "list_documents")
    expect(at(documents, "items", 0)).not.toHaveProperty("url")
    expect(at(await ok(full, "list_documents", { fields: ["url"] }), "items", 0, "url")).toContain("/documents/")
  })

  it("leaves write tools out for read-only keys", async () => {
    const reader = await connect({ ...fullScope, permission: "read" })
    const names = (await reader.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain("list_activities")
    expect(names).toContain("get_document")
    expect(names).not.toContain("save_activity")
    expect(names).not.toContain("control_timer")
    expect(names).not.toContain("delete_permanently")
    const attempt = await call(reader, "save_activity", { title: "Nope", area: "Fitness" })
    expect(attempt.ok).toBe(false)
    expect(attempt.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(attempt.data.message).toContain("read-only")
    const logged = telemetry.filter((event) => event.tool === "save_activity" && event.args.title === "Nope")

    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatchObject({ ok: false, errorCode: "TOOL_NOT_AVAILABLE", args: { area: "Fitness" } })
    expect(logged[0]!.responseBytes).toBeGreaterThan(0)

    const unknown = await call(reader, "make_coffee", {})
    expect(unknown.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(unknown.data.nextStep).toContain("tools/list")
  })

  it("annotates tools for client approval policies", async () => {
    const tools = (await full.listTools()).tools
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(tools.length).toBe(32)
    expect(byName.get("list_activities")?.annotations).toMatchObject({ readOnlyHint: true })
    expect(byName.get("save_activity")?.inputSchema.additionalProperties).toBe(false)
    expect(byName.get("save_drawing")?.annotations).toEqual({ destructiveHint: false })
    expect(byName.get("complete_activity")?.annotations).toEqual({ destructiveHint: false, idempotentHint: true })
    expect(byName.get("delete_permanently")?.annotations).toEqual({ destructiveHint: true })
  })

  it("keeps tools/list and instructions small enough to load cheaply", async () => {
    const tools = (await full.listTools()).tools
    expect(byteLength(JSON.stringify(tools))).toBeLessThan(25_000)
    expect(byteLength(full.getInstructions() ?? "")).toBeLessThan(1_900)
    const saveDrawing = tools.find((tool) => tool.name === "save_drawing")
    expect(JSON.stringify(saveDrawing).match(/"dashed"/g)).toHaveLength(1)
    expect(saveDrawing?.inputSchema.definitions).toHaveProperty("shape")
    const saveActivity = tools.find((tool) => tool.name === "save_activity")
    expect(Object.keys(saveActivity?.inputSchema.definitions ?? {}).sort()).toEqual(["child", "series", "timer"])
    for (const removed of ["move_document", "delete_activity", "restore_goal", "delete_document", "whoami", "list_areas"]) {
      expect(tools.map((tool) => tool.name)).not.toContain(removed)
    }
  })

  let diagramId: string
  let diagramDocId: string

  it("draws a laid-out, bound, rough diagram on a document and reads it back", async () => {
    const doc = await ok(full, "save_document", { title: "Architecture", content: "Overview" })
    diagramDocId = str(at(doc, "document", "id"))
    const saved = await ok(full, "save_drawing", {
      owner: { kind: "document", ref: "Architecture" },
      layout: "row",
      shapes: [
        { kind: "text", id: "title", text: "Request flow", x: 0, y: 0, size: "l" },
        { kind: "rect", id: "web", label: "Web app", fill: "chart-1", rough: true },
        { kind: "diamond", id: "auth", label: "Signed in?", stroke: "chart-2", rough: true },
        { kind: "ellipse", id: "db", label: "Turso\nper workspace", fill: "chart-3", rough: true },
        { kind: "arrow", from: "web", to: "auth", label: "request", rough: true },
        { kind: "arrow", from: "auth", to: "db", rough: true },
      ],
    })
    diagramId = str(saved.drawingId)
    expect(saved.created).toBe(true)
    expect(saved.shapeCount).toBe(6)
    expect(rows(saved.shapes).find((shape) => shape.id === "web")).toMatchObject({
      kind: "rect",
      label: "Web app",
      fill: "chart-1",
      rough: true,
      w: 140,
      h: 64,
    })
    const byId = boxesById(saved.shapes)
    const [web, auth, db] = ["web", "auth", "db"].map((id) => box(byId.get(id)))
    if (!web || !auth || !db) throw new Error("missing boxes")
    expect(auth.h).toBeGreaterThan(web.h)
    expect(auth.x).toBeGreaterThanOrEqual(web.x + web.w + 80)
    expect(db.x).toBeGreaterThanOrEqual(auth.x + auth.w + 80)
    expect(web.y).toBeGreaterThan(0)
    const arrows = rows(saved.shapes).filter((shape) => shape.kind === "arrow")
    expect(arrows.map((arrow) => [arrow.id, arrow.from, arrow.to])).toEqual([
      ["arrow-1", "web", "auth"],
      ["arrow-2", "auth", "db"],
    ])
    expect(num(at(arrows, 0, "start", 0))).toBeGreaterThanOrEqual(web.x + web.w)
    expect(num(at(arrows, 0, "end", 0))).toBeLessThanOrEqual(auth.x)

    const body = await ok(full, "get_document", { document: diagramDocId })
    expect(body.content).toBe(`Overview\n\n<bios-drawing id="${diagramId}" />`)
    expect(body.contentHead).toBe(saved.contentHead)

    const listed = await ok(full, "get_drawing", { owner: { kind: "document", ref: diagramDocId } })
    expect(listed.drawings).toEqual([
      expect.objectContaining({ drawingId: diagramId, shapeCount: 6, bounds: saved.bounds }),
    ])
    const read = await ok(full, "get_drawing", { owner: { kind: "document", ref: diagramDocId }, drawingId: diagramId })
    expect(read.shapes).toEqual(saved.shapes)

    const loaded = await loadContent(useCaseContext, { owner: { kind: "document", id: diagramDocId } })
    const ydoc = new Y.Doc()
    if (!loaded.unchanged) Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
    const stored = drawingOf(ydoc, diagramId)
    expect(stored?.size).toBe(6)
    const shapes = readShapes(stored)
    expect(shapes).toHaveLength(6)
    for (const map of stored!.values()) expect(shapeSchema.safeParse(map.toJSON()).success).toBe(true)
    expect(shapes.find((shape) => shape.id === "arrow-1")).toMatchObject({
      start: { shapeId: "web" },
      end: { shapeId: "auth" },
      rough: true,
    })
    const block = ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .toArray()
      .find((node) => node instanceof Y.XmlElement && node.nodeName === "drawing") as Y.XmlElement
    expect(JSON.parse(block.getAttribute("snapshot") as string)).toHaveLength(6)
    ydoc.destroy()
  })

  it("branches a flow layout along arrows so no arrow crosses a box", async () => {
    const doc = await ok(full, "save_document", { title: "Branching" })
    const docId = at(doc, "document", "id")
    expect(doc.contentHead).toEqual(expect.any(String))
    const saved = await ok(full, "save_drawing", {
      owner: { kind: "document", ref: docId },
      expectedHead: doc.contentHead,
      shapes: [
        { kind: "rect", id: "browser", label: "Browser" },
        { kind: "rect", id: "web", label: "Web app" },
        { kind: "diamond", id: "auth", label: "Signed in?" },
        { kind: "ellipse", id: "db", label: "Workspace DB" },
        { kind: "rect", id: "signin", label: "Sign-in page" },
        { kind: "arrow", from: "browser", to: "web" },
        { kind: "arrow", from: "web", to: "auth" },
        { kind: "arrow", from: "auth", to: "db", label: "yes" },
        { kind: "arrow", from: "auth", to: "signin", label: "no" },
      ],
    })
    const byId = boxesById(saved.shapes)
    const [browser, web, auth, db, signin] = ["browser", "web", "auth", "db", "signin"].map((id) => box(byId.get(id)))
    if (!browser || !web || !auth || !db || !signin) throw new Error("missing boxes")
    const centerX = (each: Box) => each.x + each.w / 2
    expect(web.x).toBeGreaterThanOrEqual(browser.x + browser.w + 80)
    expect(auth.x).toBeGreaterThanOrEqual(web.x + web.w + 80)
    expect(centerX(db)).toBe(centerX(signin))
    expect(Math.min(db.x, signin.x)).toBeGreaterThanOrEqual(auth.x + auth.w + 80)
    expect(signin.y).toBeGreaterThanOrEqual(db.y + db.h + 80)
    const toSignin = rows(saved.shapes).find((shape) => shape.kind === "arrow" && shape.to === "signin")
    expect(segmentHitsBox(point(toSignin?.start), point(toSignin?.end), db)).toBe(false)
    const toDb = rows(saved.shapes).find((shape) => shape.kind === "arrow" && shape.to === "db")
    expect(segmentHitsBox(point(toDb?.start), point(toDb?.end), signin)).toBe(false)

    const looped = await ok(full, "save_drawing", {
      owner: { kind: "document", ref: docId },
      layout: "flow",
      shapes: [
        { kind: "rect", id: "a", label: "A" },
        { kind: "rect", id: "b", label: "B" },
        { kind: "rect", id: "c", label: "C" },
        { kind: "arrow", from: "a", to: "b" },
        { kind: "arrow", from: "b", to: "c" },
        { kind: "arrow", from: "c", to: "a" },
      ],
    })
    const loopedBoxes = boxesById(looped.shapes)
    const xs = ["a", "b", "c"].map((id) => box(loopedBoxes.get(id)).x)
    expect(xs).toEqual(xs.toSorted((a, b) => a - b))
    expect(new Set(xs).size).toBe(3)
  })

  it("adds, updates and removes shapes without touching the rest", async () => {
    const owner = { kind: "document", ref: diagramDocId }
    const before = await ok(full, "get_drawing", { owner, drawingId: diagramId })
    const authBefore = rows(before.shapes).find((shape) => shape.id === "auth")
    const edited = await ok(full, "save_drawing", {
      owner,
      drawingId: diagramId,
      expectedHead: before.contentHead,
      add: [
        { kind: "rect", id: "cache", label: "Edge cache", fill: "chart-4" },
        { kind: "arrow", from: "web", to: "cache", dashed: true },
      ],
      update: [{ id: "db", fill: "chart-5", label: "Turso database\nper workspace" }],
      remove: ["arrow-2"],
    })
    expect(edited.created).toBeUndefined()
    const byId = new Map(rows(edited.shapes).map((shape) => [str(shape.id), shape]))
    expect([...byId.keys()].sort()).toEqual(["arrow-1", "arrow-3", "auth", "cache", "db", "title", "web"])
    expect(byId.get("auth")).toEqual(authBefore)
    expect(byId.get("db")).toMatchObject({ fill: "chart-5", label: "Turso database\nper workspace" })
    expect(byId.get("arrow-3")).toMatchObject({ from: "web", to: "cache", dashed: true })
    const [web, cache] = [box(byId.get("web")), box(byId.get("cache"))]
    expect(cache.x + cache.w / 2).toBe(web.x + web.w / 2)
    expect(cache.y).toBeGreaterThanOrEqual(web.y + web.h + 80)

    const body = await ok(full, "get_document", { document: diagramDocId })
    expect(str(body.content).match(/bios-drawing/g)).toHaveLength(1)

    const stale = await call(full, "save_drawing", {
      owner,
      drawingId: diagramId,
      expectedHead: before.contentHead,
      remove: ["cache"],
    })
    expect(stale.data.error).toBe("CONTENT_CONFLICT")
  })

  it("places a new box joined to an existing one next to it, clear of every box", async () => {
    const doc = await ok(full, "save_document", { title: "Edge placement" })
    const owner = { kind: "document", ref: at(doc, "document", "id") }
    const saved = await ok(full, "save_drawing", {
      owner,
      shapes: [
        { kind: "rect", id: "browser", label: "Browser" },
        { kind: "rect", id: "webapp", label: "Web app" },
        { kind: "ellipse", id: "db", label: "Workspace DB" },
        { kind: "arrow", from: "browser", to: "webapp" },
        { kind: "arrow", from: "webapp", to: "db" },
      ],
    })
    const edited = await ok(full, "save_drawing", {
      owner,
      drawingId: saved.drawingId,
      add: [
        { kind: "rect", id: "edge", label: "Edge cache" },
        { kind: "arrow", from: "webapp", to: "edge" },
        { kind: "rect", id: "cdn", label: "CDN" },
        { kind: "arrow", from: "webapp", to: "cdn" },
        { kind: "rect", id: "notes", label: "Loose note" },
      ],
    })
    const byId = boxesById(edited.shapes)
    const [browser, webapp, edge, cdn, notes] = ["browser", "webapp", "edge", "cdn", "notes"].map((id) =>
      box(byId.get(id))
    )
    if (!browser || !webapp || !edge || !cdn || !notes) throw new Error("missing boxes")
    expect(edge.x + edge.w / 2).toBe(webapp.x + webapp.w / 2)
    expect(edge.y).toBe(webapp.y + webapp.h + 80)
    expect(edge.x).toBeGreaterThan(browser.x + browser.w)
    expect(cdn.x + cdn.w / 2).toBe(webapp.x + webapp.w / 2)
    expect(cdn.y).toBeGreaterThanOrEqual(edge.y + edge.h + 80)
    expect(notes.x).toBe(browser.x)
    const boxes = [...byId.values()]
    for (const a of boxes) {
      for (const b of boxes) {
        if (a.id === b.id) continue
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
        expect(apart, `${a.id} overlaps ${b.id}`).toBe(true)
      }
    }
    const toEdge = rows(edited.shapes).find((shape) => shape.kind === "arrow" && shape.to === "edge")
    expect(num(at(toEdge, "start", 1))).toBeGreaterThanOrEqual(webapp.y + webapp.h)
  })

  it("refuses arrows bound to shapes that don't exist", async () => {
    const result = await call(full, "save_drawing", {
      owner: { kind: "document", ref: diagramDocId },
      drawingId: diagramId,
      add: [{ kind: "arrow", from: "web", to: "nope" }],
    })
    expect(result.data.error).toBe("SHAPE_NOT_FOUND")
    expect(result.data.availableShapeIds).toEqual(expect.arrayContaining(["web", "auth", "db", "cache"]))
    expect(result.data.nextStep).toContain("[x, y]")

    const stray = await call(full, "save_drawing", {
      owner: { kind: "document", ref: diagramDocId },
      drawingId: diagramId,
      add: [{ kind: "text", text: "Hi", x: 1, y: 1, fill: "chart-1" }],
    })
    expect(stray.data.error).toBe("INVALID_SHAPE")
    expect(stray.data.message).toContain("fill")
    const both = await call(full, "save_drawing", {
      owner: { kind: "document", ref: diagramDocId },
      shapes: [],
      remove: ["web"],
    })
    expect(both.data.error).toBe("INVALID_ARGUMENTS")
  })

  it("places a new drawing where position says", async () => {
    const owner = { kind: "document", ref: diagramDocId }
    const placed = await ok(full, "save_drawing", {
      owner,
      position: { afterAnchor: "Overview" },
      shapes: [{ kind: "ellipse", label: "Start" }],
    })
    const body = str((await ok(full, "get_document", { document: diagramDocId })).content)
    expect(body.indexOf(str(placed.drawingId))).toBeLessThan(body.indexOf(diagramId))
    const listed = await ok(full, "get_drawing", { owner })
    expect(rows(listed.drawings).map((drawing) => drawing.drawingId)).toEqual([placed.drawingId, diagramId])
    const ambiguous = await call(full, "save_drawing", {
      owner,
      position: { afterAnchor: "Overview", afterBlockId: "x" },
      shapes: [],
    })
    expect(ambiguous.data.error).toBe("INVALID_ARGUMENTS")
  })

  it("guards drawings in the daily note with allowDeletingRichBlocks", async () => {
    const note = await ok(full, "get_or_create_daily_note", { date: "yesterday", append: "Sketch below" })
    const drawn = await ok(full, "save_drawing", {
      owner: { kind: "document", ref: at(note, "document", "id") },
      shapes: [{ kind: "rect", label: "Idea" }],
    })
    const tag = `<bios-drawing id="${str(drawn.drawingId)}" />`

    expect((await ok(full, "get_or_create_daily_note", { date: "yesterday" })).content).toContain(tag)

    const blocked = await call(full, "get_or_create_daily_note", {
      date: "yesterday",
      patch: [{ op: "replace", oldText: tag, newText: "" }],
    })
    expect(blocked.data.error).toBe("RICH_CONTENT_DELETION_BLOCKED")
    const removed = await ok(full, "get_or_create_daily_note", {
      date: "yesterday",
      patch: [{ op: "replace", oldText: tag, newText: "" }],
      allowDeletingRichBlocks: true,
    })
    expect(removed.content).not.toContain("bios-drawing")
  })

  it("keeps a Fitness-only key inside Fitness", async () => {
    const fitness = await connect({
      ...fullScope,
      areaIds: [fitnessId],
      includeGoals: false,
      includeDailyNotes: false,
      includeNotebook: false,
      manageSchema: false,
    })
    const names = (await fitness.listTools()).tools.map((tool) => tool.name)
    for (const hidden of ["save_activity_type", "save_activity_field", "list_goals", "get_or_create_daily_note", "save_area", "delete_permanently"]) {
      expect(names).not.toContain(hidden)
    }
    expect((await call(fitness, "save_activity_type", { name: "Sneaky" })).ok).toBe(false)

    const areas = await ok(fitness, "get_workspace_overview")
    expect(rows(areas.areas).map((area) => area.key)).toEqual(["FIT"])
    const listed = rows((await ok(fitness, "list_activities", { includeDone: true })).items)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every((item) => item.area === "Fitness")).toBe(true)

    const [report] = await activitiesNamed("Quarterly board report")
    for (const ref of ["WORK-1", report!.id]) {
      const read = await call(fitness, "get_activity", { activity: ref })
      expect(read.data.error).toBe("ACTIVITY_NOT_FOUND")
      expect(read.text).not.toContain("Quarterly")
      const update = await call(fitness, "save_activity", { id: ref, title: "Hijacked" })
      expect(update.data.error).toBe("ACTIVITY_NOT_FOUND")
      const move = await call(fitness, "move_activity", { activity: ref, area: "Fitness" })
      expect(move.data.error).toBe("ACTIVITY_NOT_FOUND")
    }
    const intoWork = await call(fitness, "save_activity", { title: "Sneak in", area: "Work" })
    expect(intoWork.data.error).toBe("AREA_NOT_FOUND")
    expect(intoWork.data.availableAreas).toEqual([{ id: fitnessId, key: "FIT", name: "Fitness" }])

    const auto = await ok(fitness, "save_activity", { title: "Morning stretch" })
    expect(at(auto, "activity", "areaId")).toBe(fitnessId)

    await ok(full, "control_timer", { activity: "WORK-1", action: "play" })
    const conflict = await call(fitness, "control_timer", { activity: workoutKey, action: "play" })
    expect(conflict.data.error).toBe("TIMER_RUNNING_IN_OTHER_AREA")
    expect(conflict.text).not.toContain("Quarterly")
    expect(conflict.text).not.toContain("WORK")
    expect(at(await ok(full, "get_routine_state"), "root", "title")).toBe("Quarterly board report")
    expect(await ok(fitness, "get_routine_state")).toEqual({ active: false })
    expect((await ok(fitness, "get_workspace_overview")).activeTimer).toEqual({ active: false })
    const hiddenRoutine = await call(fitness, "get_routine_state", { activity: "WORK-1" })
    expect(hiddenRoutine.text).not.toContain("Quarterly")


    const summary = await ok(fitness, "summarize_time", { groupBy: "area" })
    expect(rows(summary.groups).map((group) => group.label)).toEqual(["Fitness"])

    const workDocId = at(
      await ok(full, "save_document", { title: "Board deck notes", owner: { kind: "area", ref: "Work" } }),
      "document",
      "id"
    )
    const fitDocId = at(
      await ok(full, "save_document", { title: "Mobility notes", owner: { kind: "area", ref: "Fitness" } }),
      "document",
      "id"
    )
    const titles = rows((await ok(fitness, "list_documents")).items).map((item) => item.title)
    expect(titles).toContain("Mobility notes")
    expect(titles).not.toContain("Board deck notes")
    expect(titles).not.toContain("Training plan")
    expect((await call(fitness, "get_document", { document: workDocId })).data.error).toBe("DOCUMENT_NOT_FOUND")
    expect(at(await ok(fitness, "get_document", { document: fitDocId }), "document", "title")).toBe("Mobility notes")
    const loose = await call(fitness, "save_document", { title: "Loose page" })
    expect(loose.data.error).toBe("SCOPE_FORBIDDEN")

    const workDrawing = await call(fitness, "save_drawing", {
      owner: { kind: "activity", ref: "WORK-1" },
      shapes: [{ kind: "rect", label: "Sneaky" }],
    })
    expect(workDrawing.data.error).toBe("ACTIVITY_NOT_FOUND")
    expect((await call(fitness, "get_drawing", { owner: { kind: "document", ref: diagramDocId } })).data.error).toBe(
      "DOCUMENT_NOT_FOUND"
    )
    expect((await call(fitness, "get_drawing", { owner: { kind: "document", ref: workDocId } })).data.error).toBe(
      "DOCUMENT_NOT_FOUND"
    )
    const fitDrawing = await ok(fitness, "save_drawing", {
      owner: { kind: "activity", ref: workoutKey },
      layout: "column",
      shapes: [
        { kind: "rect", id: "warm", label: "Warm up" },
        { kind: "rect", id: "lift", label: "Lift" },
        { kind: "arrow", from: "warm", to: "lift" },
      ],
    })
    const [warm, lift] = list(fitDrawing.shapes).slice(0, 2).map(box)
    if (!warm || !lift) throw new Error("missing boxes")
    expect(lift.y).toBeGreaterThanOrEqual(warm.y + warm.h + 80)
    const onActivity = await ok(fitness, "get_drawing", { owner: { kind: "activity", ref: workoutKey } })
    expect(at(onActivity, "drawings", 0, "drawingId")).toBe(fitDrawing.drawingId)
    expect((await ok(fitness, "get_activity", { activity: workoutKey })).content).toContain(str(fitDrawing.drawingId))

    await ok(full, "save_activity", { id: "WORK-1", type: "Task" })
    await ok(full, "save_activity", { title: "Office gym", area: "Work", type: "Workout", fields: { Weight: 100 } })
    const fullSchema = await ok(full, "get_activity_schema")
    const fitSchema = await ok(fitness, "get_activity_schema")
    const countOf = (schema: Json, name: string) =>
      num(rows(schema.types).find((type) => type.name === name)?.activityCount)
    const valuesOf = (schema: Json, name: string) =>
      num(rows(schema.fields).find((field) => field.name === name)?.valueCount)
    expect(countOf(fullSchema, "Task")).toBe(1)
    expect(countOf(fitSchema, "Task")).toBe(0)
    expect(countOf(fitSchema, "Workout")).toBe(countOf(fullSchema, "Workout") - 1)
    const weight = (await useCaseContext.repos.activityFields.list()).find((field) => field.name === "Weight")!
    const fitnessRows = await hydrateActivities(
      useCaseContext.repos,
      await useCaseContext.repos.activities.list({ areaId: fitnessId })
    )
    const fitnessWeights = fitnessRows.filter((row) => weight.id in row.fields).length
    expect(fitnessWeights).toBeGreaterThan(0)
    expect(valuesOf(fitSchema, "Weight")).toBe(fitnessWeights)
    expect(valuesOf(fullSchema, "Weight")).toBe(fitnessWeights + 1)
    expect(JSON.stringify(fitSchema)).not.toContain("Quarterly")
  })

  it("keeps parent and child activities in the same area", async () => {
    const intoOtherArea = await call(full, "save_activity", { title: "Cross child", area: "Work", parent: workoutKey })
    expect(intoOtherArea.data.error).toBe("INVALID_ARGUMENTS")
    expect(await activitiesNamed("Cross child")).toHaveLength(0)

    const loose = obj((await ok(full, "save_activity", { title: "Loose work item", area: "Work" })).activity)
    const reparent = await call(full, "move_activity", { activity: loose.key, parent: workoutKey })
    expect(reparent.data.error).toBe("INVALID_ARGUMENTS")
    const update = await call(full, "save_activity", { id: loose.key, parent: workoutKey })
    expect(update.data.error).toBe("INVALID_ARGUMENTS")
    const [stillLoose] = await activitiesNamed("Loose work item")
    expect(stillLoose?.parentId).toBeNull()

    const inherits = await ok(full, "save_activity", { title: "Same area child", parent: workoutKey })
    expect(at(inherits, "activity", "areaId")).toBe(fitnessId)
  })

  it("refuses trees that reach into an area the key can't see", async () => {
    const holder = obj((await ok(full, "save_activity", { title: "Mixed holder", area: "Fitness" })).activity)
    const [hidden] = await createActivities(useCaseContext, {
      activities: [{ areaId: workId, title: "Hidden work step", status: "todo", parentId: str(holder.id) }],
    })
    expect(hidden).toBeDefined()
    const fitness = await connect({ ...fullScope, areaIds: [fitnessId], includeGoals: false, manageSchema: false })
    const detail = await call(fitness, "get_activity", { activity: holder.key, includeTree: true })
    expect(detail.ok).toBe(true)
    expect(detail.text).not.toContain("Hidden work step")
    for (const [tool, args] of [
      ["trash_item", { kind: "activity", ref: holder.key, action: "delete" }],
      ["duplicate_activity", { activity: holder.key }],
      ["complete_activity", { activity: holder.key }],
    ] as const) {
      const refused = await call(fitness, tool, args)
      expect(refused.data.error).toBe("SCOPE_FORBIDDEN")
      expect(refused.text).not.toContain("Hidden work step")
    }
    const [after] = await activitiesNamed("Mixed holder")
    expect(after?.status).toBe("todo")
    expect(await activitiesNamed("Mixed holder")).toHaveLength(1)
  })

  it("rejects oversized or overly deep plans before writing", async () => {
    type Step = { title: string; children?: Step[] }
    const deep = Array.from({ length: 11 }).reduce<Step[]>((children, _, index) => [{ title: `Depth ${index}`, children }], [])
    const tooDeep = await call(full, "save_activity", { title: "Deep plan", area: "Fitness", children: deep })
    expect(tooDeep.data.error).toBe("INVALID_ARGUMENTS")
    const wide = Array.from({ length: 5 }, (_, index) => ({ title: `Wide ${index}`, series: { repeat: 50 } }))
    const tooMany = await call(full, "save_activity", { title: "Wide plan", area: "Fitness", children: wide })
    expect(tooMany.data.error).toBe("INVALID_ARGUMENTS")
    expect(await activitiesNamed("Deep plan")).toHaveLength(0)
    expect(await activitiesNamed("Wide plan")).toHaveLength(0)
  })

  it("keeps system folders and attached-only documents in place", async () => {
    await ok(full, "manage_folder", { action: "create", name: "Private stash" })
    for (const action of [
      { action: "rename", folder: "Areas", name: "Renamed" },
      { action: "move", folder: "Areas", parent: "Private stash" },
      { action: "reorder", folder: "Areas", after: "Journal" },
    ]) {
      expect((await call(full, "manage_folder", action)).data.error).toBe("SCOPE_FORBIDDEN")
    }
    expect((await call(full, "trash_item", { kind: "folder", ref: "Areas", action: "delete" })).data.error).toBe(
      "SCOPE_FORBIDDEN"
    )

    const secretId = str(at(await ok(full, "save_document", { title: "Stashed plan", folder: "Private stash" }), "document", "id"))
    await ok(full, "link_document", { action: "attach", document: secretId, owner: { kind: "activity", ref: workoutKey } })
    const fitness = await connect({
      ...fullScope,
      areaIds: [fitnessId],
      includeGoals: false,
      includeDailyNotes: false,
      includeNotebook: false,
      manageSchema: false,
    })
    const read = await call(fitness, "get_document", { document: secretId })
    expect(at(read.data, "document", "path")).toBe("(attached)")
    expect(read.data).not.toHaveProperty("document.folderId")
    expect(read.text).not.toContain("Private stash")
    const activityDocs = await call(fitness, "get_activity", { activity: workoutKey })
    expect(activityDocs.text).toContain("Stashed plan")
    expect(activityDocs.text).not.toContain("Private stash")
    expect((await call(fitness, "get_notebook_tree")).text).not.toContain("Private stash")
    await ok(fitness, "save_document", { document: secretId, content: "Edited through the activity" })
    const iconBefore = (await useCaseContext.repos.documents.byId(secretId))?.icon
    for (const [tool, args] of [
      ["save_document", { document: secretId, folder: "/" }],
      ["save_document", { document: secretId, title: "Renamed through the activity" }],
      ["save_document", { document: secretId, icon: "🔥" }],
      ["duplicate_document", { document: secretId }],
      ["trash_item", { kind: "document", ref: secretId, action: "delete" }],
    ] as const) {
      expect((await call(fitness, tool, args)).data.error).toBe("SCOPE_FORBIDDEN")
    }
    expect(await useCaseContext.repos.documents.byId(secretId)).toMatchObject({ title: "Stashed plan", icon: iconBefore })

    const note = await ok(full, "get_or_create_daily_note", { date: "today" })
    const noteId = str(at(note, "document", "id"))
    await ok(full, "link_document", { action: "attach", document: noteId, owner: { kind: "activity", ref: workoutKey } })
    expect((await call(fitness, "get_document", { document: noteId })).data.error).toBe("DOCUMENT_NOT_FOUND")
    expect((await call(fitness, "get_activity", { activity: workoutKey })).text).not.toContain(noteId)
  })

  it("never creates a field from a mistyped reference, and keeps scoped keys off option removal", async () => {
    const before = (await useCaseContext.repos.activityFields.list()).length
    const typo = await call(full, "save_activity_type", { name: "Workout", fields: [{ field: "Wieght" }] })
    expect(typo.data.error).toBe("ACTIVITY_FIELD_NOT_FOUND")
    expect((await useCaseContext.repos.activityFields.list()).length).toBe(before)

    const scopedAdmin = await connect({ ...fullScope, areaIds: [fitnessId], manageSchema: true })
    const removal = await call(scopedAdmin, "save_activity_field", { field: "Split", options: { remove: ["Legs"] } })
    expect(removal.data.error).toBe("SCOPE_FORBIDDEN")
    const dropping = await call(scopedAdmin, "save_activity_field", { field: "Split", options: { set: ["Push", "Pull"] } })
    expect(dropping.data.error).toBe("SCOPE_FORBIDDEN")
    await ok(scopedAdmin, "save_activity_field", { field: "Split", options: { add: ["Core"] } })
    expect((await scopedAdmin.listTools()).tools.map((tool) => tool.name)).not.toContain("delete_permanently")
  })

  it("rejects month offsets and unknown drawing ids", async () => {
    const month = await call(full, "log_time", { sessions: [{ activity: workoutKey, durationMinutes: 5, endedAt: "-P1M" }] })
    expect(month.data.error).toBe("INVALID_TIME")
    const huge = await call(full, "log_time", { sessions: [{ activity: workoutKey, durationMinutes: 5, endedAt: "-P999999D" }] })
    expect(huge.data.error).toBe("INVALID_TIME")
    expect((await ok(full, "log_time", { sessions: [{ activity: workoutKey, durationMinutes: 5, endedAt: "-PT2H30M" }] })).logged).toHaveLength(1)

    const owner = { kind: "document", ref: diagramDocId }
    const missing = await call(full, "save_drawing", { owner, drawingId: "no-such-drawing", add: [{ kind: "rect", label: "X" }] })
    expect(missing.data.error).toBe("DRAWING_NOT_FOUND")
    const malformed = await call(full, "save_drawing", { owner, drawingId: "bad id!", add: [{ kind: "rect", label: "X" }] })
    expect(malformed.data.error).toBe("INVALID_ARGUMENTS")
    const body = str((await ok(full, "get_document", { document: diagramDocId })).content)
    expect(body).not.toContain("no-such-drawing")
  })

  it("reports every call to the telemetry hook", async () => {

    const events: McpTelemetryEvent[] = []
    const client = await connect(fullScope, { onTelemetry: (event) => void events.push(event) })
    await ok(client, "get_workspace_overview")
    await ok(client, "list_activities", { area: "Fitness" })
    await call(client, "save_activity", { title: "Telemetry book", area: "Fitness", type: "Book" })
    await call(client, "save_activity", { title: "Telemetry typo", aera: "Fitness" })
    await call(client, "make_coffee_with_private_name", { "secret note": "x" })
    expect(events.map((event) => event.tool)).toEqual([
      "get_workspace_overview",
      "list_activities",
      "save_activity",
      "save_activity",
      "unknown",
    ])
    for (const event of events) {
      expect(event.workspaceId).toBe(WORKSPACE_ID)
      expect(event.userId).toBe("user-1")
      expect(event.keyId).toBe("key-1")
      expect(event.mode).toBe("full")
      expect(event.responseBytes).toBeGreaterThan(0)
      expect(event.durationMs).toBeGreaterThanOrEqual(0)
    }
    expect(events[0]).toMatchObject({ ok: true })
    expect(events[2]).toMatchObject({ ok: false, errorCode: "ACTIVITY_TYPE_NOT_FOUND", args: { type: "Book" } })
    expect(events[3]).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS", argKeys: ["title"] })
    expect(events[4]).toMatchObject({ ok: false, errorCode: "TOOL_NOT_AVAILABLE", argKeys: [] })

  })
})

describe("compact mode", () => {
  const CORE = [
    "get_workspace_overview",
    "list_activities",
    "save_activity",
    "control_timer",
    "get_or_create_daily_note",
    "get_document",
  ]
  const fitnessScope: NormalizedMcpKeyScope = {
    ...fullScope,
    areaIds: [],
    includeGoals: false,
    includeDailyNotes: false,
    includeNotebook: false,
    manageSchema: false,
  }

  it("lists only the core tools and the meta-tools, with short instructions", async () => {
    const compact = await connect(fullScope, { mode: "compact" })
    const tools = (await compact.listTools()).tools
    expect(tools.map((tool) => tool.name)).toEqual([...CORE, "bios_describe", "bios_read", "bios_write"])
    expect(byteLength(JSON.stringify(tools))).toBeLessThan(9_500)
    const instructions = compact.getInstructions() ?? ""
    expect(byteLength(instructions)).toBeLessThan(1_900)
    expect(instructions).toContain("bios_describe")
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get("bios_describe")?.annotations).toEqual({ readOnlyHint: true })
    expect(byName.get("bios_read")?.annotations).toEqual({ readOnlyHint: true })
    expect(byName.get("bios_write")?.annotations).toEqual({ destructiveHint: true })
  })

  it("describes, writes and reads a drawing through the meta-tools, logged once as the tool that ran", async () => {
    const compact = await connect(fullScope, { mode: "compact" })
    const index = await ok(compact, "bios_describe")
    expect(index.listedDirectly).toEqual(CORE)
    expect(rows(at(index, "domains", "drawings")).map((tool) => tool.name)).toEqual(["get_drawing", "save_drawing"])
    expect(at(index, "domains", "drawings", 1)).toMatchObject({ access: "write", summary: expect.stringContaining("Draw diagrams") })
    expect(Object.values(obj(index.domains)).flatMap(rows).map((tool) => tool.name)).not.toContain("save_activity")

    const drawings = await ok(compact, "bios_describe", { domain: "drawings" })
    const saveDrawing = rows(drawings.tools).find((tool) => tool.name === "save_drawing")
    expect(saveDrawing?.description).toContain("layout")
    expect(at(saveDrawing, "inputSchema", "definitions")).toHaveProperty("shape")
    const single = await ok(compact, "bios_describe", { tool: "get_drawing" })
    expect(single).toMatchObject({ name: "get_drawing", access: "read" })
    const pair = await ok(compact, "bios_describe", { tool: ["save_document", "save_drawing"] })
    expect(rows(pair.tools).map((tool) => tool.name)).toEqual(["save_document", "save_drawing"])
    const domains = await ok(compact, "bios_describe", { domain: ["drawings", "trash"] })
    expect(rows(domains.domains).map((each) => each.domain)).toEqual(["drawings", "trash"])
    const repeated = await ok(compact, "bios_describe", { tool: ["get_drawing", "get_drawing"] })
    expect(rows(repeated.tools).map((tool) => tool.name)).toEqual(["get_drawing"])
    const tooMany = await call(compact, "bios_describe", { tool: Array.from({ length: 33 }, (_, index) => `tool_${index}`) })
    expect(tooMany.data.error).toBe("INVALID_ARGUMENTS")

    await ok(compact, "bios_write", { tool: "save_document", args: { title: "Compact sketch" } })
    const before = telemetry.length
    const owner = { kind: "document", ref: "Compact sketch" }
    const saved = await ok(compact, "bios_write", {
      tool: "save_drawing",
      args: {
        owner,
        shapes: [
          { kind: "rect", id: "a", label: "A" },
          { kind: "rect", id: "b", label: "B" },
          { kind: "arrow", from: "a", to: "b" },
        ],
      },
    })
    const read = await ok(compact, "bios_read", { tool: "get_drawing", args: { owner, drawingId: saved.drawingId } })
    expect(read.shapes).toHaveLength(3)
    const events = telemetry.slice(before)
    expect(events.map((event) => [event.tool, event.mode, event.ok])).toEqual([
      ["save_drawing", "compact", true],
      ["get_drawing", "compact", true],
    ])
    expect(events[0]!.args).toMatchObject({ owner })

    const direct = await call(compact, "get_activity_schema")
    expect(direct.ok).toBe(true)
    expect(telemetry.at(-1)).toMatchObject({ tool: "get_activity_schema", mode: "compact", ok: true })
  })

  it("keeps reads and writes apart and validates the meta-tools' own arguments", async () => {
    const compact = await connect(fullScope, { mode: "compact" })
    const wrongRead = await call(compact, "bios_read", { tool: "save_drawing", args: {} })
    expect(wrongRead.data.error).toBe("WRONG_DISPATCH_TOOL")
    expect(wrongRead.data.nextStep).toContain("bios_write")
    expect(telemetry.at(-1)).toMatchObject({ tool: "save_drawing", mode: "compact", errorCode: "WRONG_DISPATCH_TOOL" })
    const wrongWrite = await call(compact, "bios_write", { tool: "get_drawing", args: {} })
    expect(wrongWrite.data.error).toBe("WRONG_DISPATCH_TOOL")
    expect(wrongWrite.data.nextStep).toContain("bios_read")

    const badMeta = await call(compact, "bios_read", { name: "get_drawing" })
    expect(badMeta.data.error).toBe("INVALID_ARGUMENTS")
    expect(telemetry.at(-1)).toMatchObject({ tool: "bios_read", errorCode: "INVALID_ARGUMENTS" })
    const badArgs = await call(compact, "bios_read", { tool: "list_goals", args: { sortBy: "title" } })
    expect(badArgs.data.error).toBe("INVALID_ARGUMENTS")
    expect(telemetry.at(-1)).toMatchObject({ tool: "list_goals", errorCode: "INVALID_ARGUMENTS" })
    const unknown = await call(compact, "bios_read", { tool: "make_coffee" })
    expect(unknown.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(unknown.data.nextStep).toContain("bios_describe")
    const both = await call(compact, "bios_describe", { domain: "goals", tool: "list_goals" })
    expect(both.data.error).toBe("INVALID_ARGUMENTS")
  })

  it("never shows a read-only key a write tool", async () => {
    const reader = await connect({ ...fullScope, permission: "read" }, { mode: "compact" })
    const names = (await reader.listTools()).tools.map((tool) => tool.name)
    expect(names).toEqual(["get_workspace_overview", "list_activities", "get_document", "bios_describe", "bios_read"])
    const index = await call(reader, "bios_describe")
    for (const tool of Object.values(obj(index.data.domains)).flatMap(rows)) expect(tool.access).toBe("read")
    for (const write of ["save_", "delete_permanently", "trash_item", "log_time", "manage_folder"]) {
      expect(index.text).not.toContain(write)
    }
    expect((await call(reader, "bios_describe", { tool: "save_drawing" })).data.error).toBe("TOOL_NOT_AVAILABLE")
    const attempt = await call(reader, "bios_read", { tool: "save_drawing", args: { owner: { kind: "document", ref: "x" } } })
    expect(attempt.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(attempt.data.message).toContain("read-only")
    const write = await call(reader, "bios_write", { tool: "save_drawing" })
    expect(write.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(write.data.message).toBe("bios_write isn't available here. This token is read-only.")
  })

  it("never shows a Fitness-only key goals, schema or area admin", async () => {
    const fitness = await connect({ ...fitnessScope, areaIds: [fitnessId] }, { mode: "compact" })
    const index = await call(fitness, "bios_describe")
    expect(index.data.domains).not.toHaveProperty("goals")
    expect(index.data.domains).not.toHaveProperty("areas")
    for (const hidden of ["list_goals", "save_goal", "save_activity_type", "save_activity_field", "save_area", "delete_permanently", "get_or_create_daily_note"]) {
      expect(index.text).not.toContain(hidden)
    }
    expect((await call(fitness, "bios_describe", { domain: "goals" })).data.error).toBe("TOOL_NOT_AVAILABLE")
    const sneaky = await call(fitness, "bios_write", { tool: "save_activity_type", args: { name: "Sneaky" } })
    expect(sneaky.data.error).toBe("TOOL_NOT_AVAILABLE")
    expect(telemetry.at(-1)).toMatchObject({
      tool: "save_activity_type",
      mode: "compact",
      ok: false,
      errorCode: "TOOL_NOT_AVAILABLE",
      args: { name: "Sneaky" },
    })
  })
})

describe("Streamable HTTP", () => {
  it("serves a full client round trip statelessly", async () => {
    const ctx = contextFor(fullScope)
    const transport = new StreamableHTTPClientTransport(new URL("https://bios.test/api/mcp"), {
      fetch: (url, init) => handleMcpHttpRequest(new Request(url, init), ctx),
    })
    const client = new Client({ name: "http-test", version: "1.0.0" })
    await client.connect(transport)
    clients.push(client)
    expect(client.getInstructions()).toContain("get_workspace_overview")
    const result = await call(client, "get_workspace_overview")
    expect(result.ok).toBe(true)
    expect(rows(result.data.areas).map((area) => area.key).sort()).toEqual(["FIT", "WORK"])


    const marker = "http-typo-marker"
    const invalid = await call(client, "list_activities", { query: marker, sortBy: "title" })
    expect(invalid.data.error).toBe("INVALID_ARGUMENTS")
    const events = telemetry.filter((event) => event.args.query === marker)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ tool: "list_activities", ok: false, errorCode: "INVALID_ARGUMENTS" })
  })

  it("reports calls a read-only key can't make over HTTP", async () => {
    const ctx = contextFor({ ...fullScope, permission: "read" })
    const transport = new StreamableHTTPClientTransport(new URL("https://bios.test/api/mcp"), {
      fetch: (url, init) => handleMcpHttpRequest(new Request(url, init), ctx),
    })
    const client = new Client({ name: "http-reader", version: "1.0.0" })
    await client.connect(transport)
    clients.push(client)
    const result = await call(client, "save_activity", { title: "HTTP nope" })
    expect(result.data.error).toBe("TOOL_NOT_AVAILABLE")
    const events = telemetry.filter((event) => event.args.title === "HTTP nope")
    expect(events).toEqual([expect.objectContaining({ tool: "save_activity", ok: false, errorCode: "TOOL_NOT_AVAILABLE" })])
  })
})

describe("activity trees that span areas", () => {
  it("never reads or changes the part of a tree outside an area-scoped key", async () => {
    const full = await connect()
    const gardenId = (await createArea(useCaseContext, { name: "Garden", key: "GDN", color: "chart-5" })).id
    const created = await ok(full, "save_activity", {
      title: "Leg day plan",
      area: "Fitness",
      children: [{ title: "Payroll review" }],
    })
    const parentId = str(at(created, "activity", "id"))
    const [child] = await activitiesNamed("Payroll review")
    await moveActivityToArea(useCaseContext, { id: child!.id, areaId: workId })
    await ok(full, "log_time", { sessions: [{ activity: child!.id, durationMinutes: 30 }] })

    const scoped = await connect({
      ...fullScope,
      areaIds: [fitnessId, gardenId],
      includeGoals: false,
      includeDailyNotes: false,
      includeNotebook: false,
      manageSchema: false,
    })
    const read = await call(scoped, "get_activity", { activity: parentId, includeTree: true })
    expect(read.ok).toBe(true)
    expect(read.text).not.toContain("Payroll")
    const entries = await call(scoped, "list_time_entries", { activity: parentId })
    expect(entries.ok).toBe(true)
    expect(entries.text).not.toContain("Payroll")

    const refused: [string, Json][] = [
      ["duplicate_activity", { activity: parentId }],
      ["move_activity", { activity: parentId, area: "Garden" }],
      ["save_activity", { id: parentId, area: "Garden" }],
      ["save_activity", { id: parentId, status: "done" }],
      ["add_activity_series", { parent: parentId, title: "Set", repeat: 2 }],
      ["complete_activity", { activity: parentId }],
      ["control_timer", { activity: parentId, action: "play" }],
      ["get_routine_state", { activity: parentId }],
      ["trash_item", { kind: "activity", ref: parentId, action: "delete" }],
    ]
    for (const [tool, args] of refused) {
      const result = await call(scoped, tool, args)
      expect(result.data.error, tool).toBe("SCOPE_FORBIDDEN")
      expect(result.text, tool).not.toContain("Payroll")
    }
    expect(await activitiesNamed("Payroll review")).toEqual([
      expect.objectContaining({ id: child!.id, areaId: workId }),
    ])
    expect((await activitiesNamed("Leg day plan")).map((row) => row.areaId)).toEqual([fitnessId])

    const renamed = await ok(scoped, "save_activity", { id: parentId, title: "Leg day" })
    expect(at(renamed, "activity", "title")).toBe("Leg day")
    await ok(full, "move_activity", { activity: parentId, area: "Garden" })
    expect((await activitiesNamed("Payroll review"))[0]!.areaId).toBe(gardenId)
  })
})

describe("folders holding what a key can't see", () => {
  it("never renames, moves or trashes a folder with hidden notes inside", async () => {
    const full = await connect()
    await ok(full, "get_or_create_daily_note", { append: "Private diary line" })
    const sharedId = str(at(await ok(full, "manage_folder", { action: "create", name: "Shared" }), "folder", "id"))
    const minutesId = str(at(await ok(full, "save_document", { title: "Board minutes", folder: sharedId }), "document", "id"))
    await ok(full, "link_document", { action: "attach", document: minutesId, owner: { kind: "area", ref: "Work" } })
    const openId = str(at(await ok(full, "manage_folder", { action: "create", name: "Open notes" }), "folder", "id"))
    await ok(full, "save_document", { title: "Stretch ideas", folder: openId })

    const notebookOnly = await connect({
      ...fullScope,
      areaIds: [fitnessId],
      includeGoals: false,
      includeDailyNotes: false,
      includeNotebook: true,
      manageSchema: false,
    })
    const refused: [string, Json][] = [
      ["manage_folder", { action: "rename", folder: "Journal", name: "Diary" }],
      ["manage_folder", { action: "move", folder: "Journal", parent: openId }],
      ["trash_item", { kind: "folder", ref: "Journal", action: "delete" }],
      ["manage_folder", { action: "rename", folder: sharedId, name: "Mine" }],
      ["trash_item", { kind: "folder", ref: sharedId, action: "delete" }],
    ]
    for (const [tool, args] of refused) {
      const result = await call(notebookOnly, tool, args)
      expect(result.data.error, `${tool} ${JSON.stringify(args)}`).toBe("SCOPE_FORBIDDEN")
    }
    const listed = await ok(notebookOnly, "list_documents", { query: "Private diary" })
    expect(listed.items).toEqual([])
    expect(at(await ok(full, "get_document", { document: minutesId }), "document", "path")).toBe("Shared")

    const renamed = await ok(notebookOnly, "manage_folder", { action: "rename", folder: openId, name: "Mobility" })
    expect(at(renamed, "folder", "name")).toBe("Mobility")
    expect((await ok(notebookOnly, "trash_item", { kind: "folder", ref: openId, action: "delete" })).deleted).toBe(
      openId
    )
  })
})

describe("restoring with an area-scoped key", () => {
  const fitnessOnly = (overrides: Partial<NormalizedMcpKeyScope> = {}): NormalizedMcpKeyScope => ({
    ...fullScope,
    areaIds: [fitnessId],
    includeGoals: false,
    includeDailyNotes: false,
    includeNotebook: true,
    manageSchema: false,
    ...overrides,
  })

  it("refuses an activity whose restored tree reaches another area, restoring nothing", async () => {
    const full = await connect()
    const fitness = await connect(fitnessOnly())
    const root = obj((await ok(full, "save_activity", { title: "Split routine", area: "Fitness" })).activity)
    const [hidden] = await createActivities(useCaseContext, {
      activities: [{ areaId: workId, title: "Hidden expense step", status: "todo", parentId: str(root.id) }],
    })
    await ok(full, "trash_item", { kind: "activity", ref: str(root.id), action: "delete" })

    const refused = await call(fitness, "trash_item", { kind: "activity", ref: str(root.id), action: "restore" })
    expect(refused.data.error).toBe("SCOPE_FORBIDDEN")
    expect(refused.text).not.toContain("Hidden expense")
    expect(await useCaseContext.repos.activities.byId(str(root.id))).toBeNull()
    expect(await useCaseContext.repos.activities.byId(hidden!.id)).toBeNull()
  })

  it("refuses an activity that would rejoin a parent in another area, leaving the parent's routine alone", async () => {
    const full = await connect()
    const fitness = await connect(fitnessOnly())
    const parent = obj((await ok(full, "save_activity", { title: "Office circuit", area: "Work" })).activity)
    const [child, sibling] = await createActivities(useCaseContext, {
      activities: [
        { areaId: fitnessId, title: "Desk stretch", status: "todo", parentId: str(parent.id) },
        { areaId: workId, title: "Desk tidy", status: "todo", parentId: str(parent.id) },
      ],
    })
    await ok(full, "control_timer", { activity: parent.key, action: "play" })
    await ok(full, "control_timer", { activity: parent.key, action: "pause" })
    await ok(full, "trash_item", { kind: "activity", ref: child!.id, action: "delete" })
    const runBefore = await useCaseContext.repos.routineRuns.byIdIncludingDeleted(str(parent.id))
    expect(runBefore).not.toBeNull()

    const refused = await call(fitness, "trash_item", { kind: "activity", ref: child!.id, action: "restore" })
    expect(refused.data.error).toBe("SCOPE_FORBIDDEN")
    expect(refused.text).not.toContain("Office circuit")
    expect(await useCaseContext.repos.activities.byId(child!.id)).toBeNull()
    expect(await useCaseContext.repos.activities.byId(sibling!.id)).not.toBeNull()
    expect(await useCaseContext.repos.routineRuns.byIdIncludingDeleted(str(parent.id))).toEqual(runBefore)
  })

  it("never restores a document or folder whose owner is outside the key's areas", async () => {
    const full = await connect()
    const fitness = await connect(fitnessOnly())
    const workDoc = str(
      at(await ok(full, "save_document", { title: "Budget memo", owner: { kind: "area", ref: "Work" } }), "document", "id")
    )
    await ok(full, "trash_item", { kind: "document", ref: workDoc, action: "delete" })
    const doc = await call(fitness, "trash_item", { kind: "document", ref: workDoc, action: "restore" })
    expect(doc.data.error).toBe("DOCUMENT_NOT_FOUND")
    expect(doc.text).not.toContain("Budget memo")
    expect(await useCaseContext.repos.documents.byId(workDoc)).toBeNull()

    const inWork = str(at(await ok(full, "manage_folder", { action: "create", name: "Payroll", parent: "Areas/Work" }), "folder", "id"))
    await ok(full, "trash_item", { kind: "folder", ref: inWork, action: "delete" })
    expect((await call(fitness, "trash_item", { kind: "folder", ref: inWork, action: "restore" })).data.error).toBe(
      "FOLDER_NOT_FOUND"
    )
    expect(await useCaseContext.repos.folders.byId(inWork)).toBeNull()

    const shelf = str(at(await ok(full, "manage_folder", { action: "create", name: "Shelf" }), "folder", "id"))
    const linked = str(at(await ok(full, "save_document", { title: "Invoice notes", folder: shelf }), "document", "id"))
    await ok(full, "link_document", { action: "attach", document: linked, owner: { kind: "area", ref: "Work" } })
    await ok(full, "trash_item", { kind: "folder", ref: shelf, action: "delete" })
    expect((await call(fitness, "trash_item", { kind: "folder", ref: shelf, action: "restore" })).data.error).toBe(
      "SCOPE_FORBIDDEN"
    )
    expect(await useCaseContext.repos.folders.byId(shelf)).toBeNull()
    await ok(full, "trash_item", { kind: "folder", ref: shelf, action: "restore" })
    expect(await useCaseContext.repos.documents.byId(linked)).not.toBeNull()
  })
})

describe("folders an area, activity or goal owns", () => {
  it("can be renamed but not moved or trashed from here", async () => {
    const full = await connect()
    await ok(full, "save_document", { title: "Fitness log", owner: { kind: "area", ref: "Fitness" } })
    const folder = await ok(full, "list_documents", { folder: "Areas/Fitness" })
    expect(folder.items).toBeDefined()
    const trashed = await call(full, "trash_item", { kind: "folder", ref: "Areas/Fitness", action: "delete" })
    expect(trashed.data.error).toBe("SCOPE_FORBIDDEN")
    expect(trashed.data.message).toContain("belongs to an area, activity or goal")
    const moved = await call(full, "manage_folder", { action: "move", folder: "Areas/Fitness", parent: "/" })
    expect(moved.data.error).toBe("SCOPE_FORBIDDEN")
    const renamed = await ok(full, "manage_folder", { action: "rename", folder: "Areas/Fitness", name: "Training" })
    expect(at(renamed, "folder", "name")).toBe("Training")
    await ok(full, "manage_folder", { action: "rename", folder: "Areas/Training", name: "Fitness" })
  })

  it("can't be carried off by moving or trashing a plain folder that holds one", async () => {
    const full = await connect()
    const [report] = await activitiesNamed("Quarterly board report")
    await ok(full, "save_document", { title: "Board deck outline", owner: { kind: "activity", ref: report!.id } })
    const owned = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "activity", id: report!.id }))
    const projects = str(at(await ok(full, "manage_folder", { action: "create", name: "Projects" }), "folder", "id"))
    const nested = str(
      at(await ok(full, "manage_folder", { action: "create", name: "Board", parent: projects }), "folder", "id")
    )
    await moveFolder(useCaseContext, { folderId: owned!.id, parentId: nested })
    const shelf = str(at(await ok(full, "manage_folder", { action: "create", name: "Shelf" }), "folder", "id"))

    const refused: [string, Json][] = [
      ["manage_folder", { action: "move", folder: projects, parent: shelf }],
      ["trash_item", { kind: "folder", ref: projects, action: "delete" }],
      ["trash_item", { kind: "folder", ref: nested, action: "delete" }],
    ]
    for (const [tool, args] of refused) {
      const result = await call(full, tool, args)
      expect(result.data.error, `${tool} ${JSON.stringify(args)}`).toBe("SCOPE_FORBIDDEN")
      expect(result.data.message).toContain("holds a folder an area, activity or goal owns")
    }
    expect((await useCaseContext.repos.folders.byId(projects))?.parentId).toBe("root")
    expect((await useCaseContext.repos.folders.byId(owned!.id))?.parentId).toBe(nested)
    const renamed = await ok(full, "manage_folder", { action: "rename", folder: projects, name: "Work projects" })
    expect(at(renamed, "folder", "name")).toBe("Work projects")
  })
})

describe("permanently deleting an area", () => {
  let worlds = 0

  const buildAreaWorld = async (full: Client, options: { destinationFolder?: boolean } = {}) => {
    worlds += 1
    const tag = String.fromCharCode(65 + Math.floor(worlds / 26), 65 + (worlds % 26))
    const source = (await createArea(useCaseContext, { name: `Plot ${tag}`, key: `P${tag}`, color: "chart-3" })).id
    const into = (await createArea(useCaseContext, { name: `Yard ${tag}`, key: `Y${tag}`, color: "chart-4" })).id
    const note = async (title: string, owner?: Json) =>
      str(at(await ok(full, "save_document", { title, ...(owner ? { owner } : {}) }), "document", "id"))
    const folderOf = async (owner: { kind: "area" | "activity"; id: string }) => {
      const folder = await useCaseContext.repos.folders.byOwner(ownerKeyOf(owner))
      if (!folder) throw new Error(`Expected a folder for ${owner.kind} ${owner.id}`)
      return folder
    }
    const activityWithNote = async (title: string) => {
      const activity = str(at(await ok(full, "save_activity", { title, area: source }), "activity", "id"))
      await note(`${title} notes`, { kind: "activity", ref: activity })
      const folder = await folderOf({ kind: "activity", id: activity })
      return { activity, folder: folder.id, folderName: folder.name }
    }
    await note(`Plot ${tag} notes`, { kind: "area", ref: source })
    if (options.destinationFolder !== false) await note(`Yard ${tag} notes`, { kind: "area", ref: into })
    const first = await activityWithNote(`Dig ${tag}`)
    const second = await activityWithNote(`Sow ${tag}`)
    const external = await note(`Loose ${tag}`)
    await ok(full, "link_document", { action: "attach", document: external, owner: { kind: "area", ref: source } })
    const binned = await note(`Binned ${tag}`)
    await ok(full, "link_document", { action: "attach", document: binned, owner: { kind: "area", ref: source } })
    await ok(full, "trash_item", { kind: "document", ref: binned, action: "delete" })
    const spare = await note(`Spare ${tag}`)
    await ok(full, "trash_item", { kind: "document", ref: spare, action: "delete" })
    const shelf = str(at(await ok(full, "manage_folder", { action: "create", name: `Shelf ${tag}` }), "folder", "id"))
    const intoFolder = options.destinationFolder === false ? "" : (await folderOf({ kind: "area", id: into })).id
    const sibling = async (name: string) =>
      intoFolder === ""
        ? ""
        : str(at(await ok(full, "manage_folder", { action: "create", name, parent: intoFolder }), "folder", "id"))
    const beds = await sibling(`Beds ${tag}`)
    const paths = await sibling(`Paths ${tag}`)
    return {
      tag,
      source,
      into,
      args: { kind: "area", ref: source, intoArea: into },
      areaFolder: (await folderOf({ kind: "area", id: source })).id,
      intoFolder,
      beds,
      paths,
      first,
      second,
      external,
      binned,
      spare,
      shelf,
    }
  }

  type AreaWorld = Awaited<ReturnType<typeof buildAreaWorld>>

  const confirmWith = (full: Client, args: Json, confirmationToken: string) =>
    call(full, "delete_permanently", { ...args, confirm: true, confirmationToken })

  const areaLives = async (id: string) => (await useCaseContext.repos.areas.byId(id)) !== null

  it("binds the confirmation to the exact notes, folders and activities it reaches", async () => {
    const full = await connect()
    await createArea(useCaseContext, { name: "Scratch", key: "SCR", color: "chart-3" })
    const first = str(at(await ok(full, "save_document", { title: "Scratch idea one" }), "document", "id"))
    const second = str(at(await ok(full, "save_document", { title: "Scratch idea two" }), "document", "id"))
    await ok(full, "link_document", { action: "attach", document: first, owner: { kind: "area", ref: "Scratch" } })
    const preview = await call(full, "delete_permanently", { kind: "area", ref: "Scratch", intoArea: "Fitness" })
    expect(preview.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(preview.data.impact).toEqual({
      activities: 0,
      folders: 0,
      areaFolder: "none",
      documents: 0,
      documentsStaying: 0,
      attachedDocuments: 1,
      binnedLinks: 0,
      revivedFolders: 0,
      into: "Fitness",
    })
    expect(preview.data.nextStep).toContain("1 attached note will lose the link to Scratch")

    await ok(full, "link_document", { action: "detach", document: first, owner: { kind: "area", ref: "Scratch" } })
    await ok(full, "link_document", { action: "attach", document: second, owner: { kind: "area", ref: "Scratch" } })
    const swapped = await call(full, "delete_permanently", {
      kind: "area",
      ref: "Scratch",
      intoArea: "Fitness",
      confirm: true,
      confirmationToken: str(preview.data.confirmationToken),
    })
    expect(swapped.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(swapped.data.impact).toEqual(preview.data.impact)
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key)).toContain("SCR")

    const deleted = await ok(full, "delete_permanently", {
      kind: "area",
      ref: "Scratch",
      intoArea: "Fitness",
      confirm: true,
      confirmationToken: str(swapped.data.confirmationToken),
    })
    expect(deleted).toMatchObject({ name: "Scratch", into: "Fitness" })
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key)).not.toContain("SCR")
  })

  it("says a renamed area folder keeps its notes in place, and voids a token issued before the rename", async () => {
    const full = await connect()
    await createArea(useCaseContext, { name: "Orchard", key: "ORC", color: "chart-5" })
    const seeds = str(
      at(await ok(full, "save_document", { title: "Seed list", owner: { kind: "area", ref: "Orchard" } }), "document", "id")
    )
    await ok(full, "save_document", { title: "Bed layout", owner: { kind: "area", ref: "Orchard" } })
    await ok(full, "link_document", { action: "attach", document: seeds, owner: { kind: "area", ref: "Orchard" } })
    const prune = obj((await ok(full, "save_activity", { title: "Prune trees", area: "Orchard" })).activity)
    const plan = str(
      at(await ok(full, "save_document", { title: "Pruning plan", owner: { kind: "activity", ref: str(prune.id) } }), "document", "id")
    )
    const args = { kind: "area", ref: "Orchard", intoArea: "Fitness" }

    const following = await call(full, "delete_permanently", args)
    expect(following.data.impact).toMatchObject({ areaFolder: "follows", documents: 3, documentsStaying: 0, attachedDocuments: 2 })
    expect(following.data.nextStep).toContain("1 activity and 3 documents will move to Fitness")
    expect(following.data.nextStep).toContain("2 attached notes (2 in its own folders) will lose the link to Orchard")
    expect(following.data.nextStep).not.toContain("binned notes")

    await ok(full, "manage_folder", { action: "rename", folder: "Areas/Orchard", name: "Orchard notes" })
    const stale = await call(full, "delete_permanently", {
      ...args,
      confirm: true,
      confirmationToken: str(following.data.confirmationToken),
    })
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toMatchObject({ areaFolder: "stays", documents: 3, documentsStaying: 2 })
    expect(stale.data.nextStep).toContain("1 activity and 1 document will move to Fitness")
    expect(stale.data.nextStep).toContain("Orchard's folder was renamed or moved, so 2 documents in it stay where they are and no longer belong to Orchard")
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key)).toContain("ORC")

    await ok(full, "delete_permanently", { ...args, confirm: true, confirmationToken: str(stale.data.confirmationToken) })
    const kept = await ok(full, "get_document", { document: seeds })
    expect(at(kept, "document", "path")).toBe("Areas / Orchard notes")
    expect(str(at(await ok(full, "get_document", { document: plan }), "document", "path"))).toMatch(
      /^Areas \/ Fitness \/ Activities \/ /
    )
  })

  it("voids a token when one of the area's own notes is attached to it after the preview", async () => {
    const full = await connect()
    await createArea(useCaseContext, { name: "Grove", key: "GRV", color: "chart-2" })
    const own = str(
      at(await ok(full, "save_document", { title: "Grove map", owner: { kind: "area", ref: "Grove" } }), "document", "id")
    )
    await ok(full, "link_document", { action: "detach", document: own, owner: { kind: "area", ref: "Grove" } })
    const args = { kind: "area", ref: "Grove", intoArea: "Fitness" }
    const preview = await call(full, "delete_permanently", args)
    expect(preview.data.impact).toMatchObject({ documents: 1, attachedDocuments: 0 })

    await ok(full, "link_document", { action: "attach", document: own, owner: { kind: "area", ref: "Grove" } })
    const stale = await call(full, "delete_permanently", {
      ...args,
      confirm: true,
      confirmationToken: str(preview.data.confirmationToken),
    })
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toMatchObject({ documents: 1, attachedDocuments: 1 })
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key)).toContain("GRV")
  })

  it("voids a token when an already renamed area folder is renamed or moved again", async () => {
    const full = await connect()
    const meadow = await createArea(useCaseContext, { name: "Meadow", key: "MDW", color: "chart-4" })
    await ok(full, "save_document", { title: "Wildflowers", owner: { kind: "area", ref: "Meadow" } })
    await ok(full, "manage_folder", { action: "rename", folder: "Areas/Meadow", name: "Meadow notes" })
    const args = { kind: "area", ref: "Meadow", intoArea: "Fitness" }
    const preview = await call(full, "delete_permanently", args)
    expect(preview.data.impact).toMatchObject({ areaFolder: "stays", documentsStaying: 1 })
    expect(preview.data.nextStep).toContain("1 document in it stays where it is and no longer belongs to Meadow")

    await ok(full, "manage_folder", { action: "rename", folder: "Areas/Meadow notes", name: "Meadow archive" })
    const renamed = await call(full, "delete_permanently", {
      ...args,
      confirm: true,
      confirmationToken: str(preview.data.confirmationToken),
    })
    expect(renamed.data.error).toBe("CONFIRMATION_REQUIRED")

    const shelf = str(at(await ok(full, "manage_folder", { action: "create", name: "Shelf" }), "folder", "id"))
    const areaFolder = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "area", id: meadow.id }))
    if (!areaFolder) throw new Error("Expected Meadow's folder")
    await moveFolder(useCaseContext, { folderId: areaFolder.id, parentId: shelf })
    const moved = await call(full, "delete_permanently", {
      ...args,
      confirm: true,
      confirmationToken: str(renamed.data.confirmationToken),
    })
    expect(moved.data.error).toBe("CONFIRMATION_REQUIRED")
    expect((await useCaseContext.repos.areas.list()).map((area) => area.key)).toContain("MDW")
  })

  it("voids a token when a different activity's note would stay, even though the count matches", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    await ok(full, "manage_folder", { action: "rename", folder: world.areaFolder, name: `${world.tag} kept` })
    await ok(full, "manage_folder", { action: "rename", folder: world.first.folder, name: "First renamed" })
    const preview = await call(full, "delete_permanently", world.args)
    expect(preview.data.impact).toMatchObject({ areaFolder: "stays", documentsStaying: 2 })

    const firstFolder = await useCaseContext.repos.folders.byId(world.first.folder)
    await useCaseContext.repos.folders.update(world.first.folder, {
      name: world.first.folderName,
      followsOwner: true,
      updatedAt: parseUtc(now()),
    })
    expect(firstFolder?.followsOwner).toBe(false)
    await ok(full, "manage_folder", { action: "rename", folder: world.second.folder, name: "Second renamed" })

    const stale = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toMatchObject({ areaFolder: "stays", documentsStaying: 2 })
    expect(await areaLives(world.source)).toBe(true)
  })

  it("voids a token when the destination folder moves or gets created after the preview", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const preview = await call(full, "delete_permanently", world.args)
    await moveFolder(useCaseContext, { folderId: world.intoFolder, parentId: world.shelf })
    const moved = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(moved.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(await areaLives(world.source)).toBe(true)

    const fresh = await buildAreaWorld(full, { destinationFolder: false })
    const beforeCreated = await call(full, "delete_permanently", fresh.args)
    await ok(full, "save_document", { title: "Yard plan", owner: { kind: "area", ref: fresh.into } })
    const created = await confirmWith(full, fresh.args, str(beforeCreated.data.confirmationToken))
    expect(created.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(await areaLives(fresh.source)).toBe(true)
  })

  it("voids a token when a note is attached after the preview and then binned", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const preview = await call(full, "delete_permanently", world.args)
    const late = str(at(await ok(full, "save_document", { title: `Late ${world.tag}` }), "document", "id"))
    await ok(full, "link_document", { action: "attach", document: late, owner: { kind: "area", ref: world.source } })
    await ok(full, "trash_item", { kind: "document", ref: late, action: "delete" })

    expect(preview.data.nextStep).toContain("1 link to binned notes will be removed and won't come back if they're restored")
    const stale = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toEqual({ ...obj(preview.data.impact), binnedLinks: 2 })
    expect(stale.data.nextStep).toContain("2 links to binned notes will be removed")
    expect(await areaLives(world.source)).toBe(true)
    const areaKey = ownerKeyOf({ kind: "area", id: world.source })
    expect((await useCaseContext.repos.attachments.forOwnerIncludingDeleted(areaKey)).map((row) => row.documentId)).toContain(late)
  })

  const createAndBinDestination = async (full: Client, world: AreaWorld) => {
    const note = str(at(await ok(full, "save_document", { title: `Yard plan ${world.tag}`, owner: { kind: "area", ref: world.into } }), "document", "id"))
    const folder = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "area", id: world.into }))
    if (!folder) throw new Error("Expected the destination folder")
    await deleteFolder(useCaseContext, { id: folder.id })
    return { note, folder: folder.id }
  }

  it("voids a token when the destination folder is binned after the preview", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full, { destinationFolder: false })
    const preview = await call(full, "delete_permanently", world.args)
    const { note, folder } = await createAndBinDestination(full, world)

    expect(preview.data.impact).toMatchObject({ revivedFolders: 0 })
    const stale = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(await areaLives(world.source)).toBe(true)
    expect(stale.data.impact).toMatchObject({ revivedFolders: 1 })
    expect(stale.data.nextStep).toContain(`the "Yard ${world.tag}" folder will come back from the bin (its other contents stay binned)`)

    const plan = await planAreaDeletion(useCaseContext, { id: world.source, intoAreaId: world.into })
    expect(plan.folderSteps.find((step) => step.id === folder)).toMatchObject({
      operation: "revive",
      markedFolderIds: [],
      markedDocumentIds: [note],
    })
    await ok(full, "delete_permanently", { ...world.args, confirm: true, confirmationToken: str(stale.data.confirmationToken) })
    expect(await useCaseContext.repos.folders.byId(folder)).not.toBeNull()
    expect(await useCaseContext.repos.documents.byId(note)).toBeNull()
  })

  it("names a revived destination by its binned name and says only when its contents stay binned", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full, { destinationFolder: false })
    const note = str(at(await ok(full, "save_document", { title: `Yard plan ${world.tag}`, owner: { kind: "area", ref: world.into } }), "document", "id"))
    await ok(full, "trash_item", { kind: "document", ref: note, action: "delete" })
    const folder = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "area", id: world.into }))
    if (!folder) throw new Error("Expected the destination folder")
    await ok(full, "manage_folder", { action: "rename", folder: folder.id, name: `Old yard ${world.tag}` })
    await deleteFolder(useCaseContext, { id: folder.id })

    const preview = await call(full, "delete_permanently", world.args)
    expect(preview.data.nextStep).toContain(`the "Old yard ${world.tag}" folder will come back from the bin as "Yard ${world.tag}".`)
    expect(preview.data.nextStep).not.toContain("other contents stay binned")
  })

  it("names the destination's Activities folder when it comes back from the bin", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full, { destinationFolder: false })
    const rake = str(at(await ok(full, "save_activity", { title: `Rake ${world.tag}`, area: world.into }), "activity", "id"))
    await ok(full, "save_document", { title: `Rake notes ${world.tag}`, owner: { kind: "activity", ref: rake } })
    const folder = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "area", id: world.into }))
    if (!folder) throw new Error("Expected the destination folder")
    await deleteFolder(useCaseContext, { id: folder.id })

    const preview = await call(full, "delete_permanently", world.args)
    expect(preview.data.nextStep).toContain(
      `the "Yard ${world.tag}" folder will come back from the bin (its other contents stay binned); Yard ${world.tag}'s Activities folder will come back from the bin (its other contents stay binned).`
    )
  })

  it("says what references moved activities get, listing a few and giving the range for more", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const source = `P${world.tag}`
    const into = `Y${world.tag}`
    const few = await call(full, "delete_permanently", world.args)
    expect(few.data.nextStep).toContain(
      `moved activities get new references (${source}-1 becomes ${into}-1 and ${source}-2 becomes ${into}-2);`
    )

    for (const title of ["Weed", "Water"]) await ok(full, "save_activity", { title: `${title} ${world.tag}`, area: world.source })
    const many = await call(full, "delete_permanently", world.args)
    expect(many.data.nextStep).toContain(`moved activities get new references (${into}-1 to ${into}-4);`)

    const single = (await createArea(useCaseContext, { name: `Patch ${world.tag}`, key: `Q${world.tag}`, color: "chart-1" })).id
    await ok(full, "save_activity", { title: `Hoe ${world.tag}`, area: single })
    const one = await call(full, "delete_permanently", { kind: "area", ref: single, intoArea: world.into })
    expect(one.data.nextStep).toContain(`the moved activity gets a new reference (Q${world.tag}-1 becomes ${into}-1);`)
  })

  it("voids a token when something inside a binned destination folder is restored after the preview", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full, { destinationFolder: false })
    const yardNote = async (title: string) => {
      const id = str(at(await ok(full, "save_document", { title: `${title} ${world.tag}`, owner: { kind: "area", ref: world.into } }), "document", "id"))
      await ok(full, "trash_item", { kind: "document", ref: id, action: "delete" })
      return id
    }
    const restored = await yardNote("Old plan")
    const kept = await yardNote("Older plan")
    const destination = await useCaseContext.repos.folders.byOwner(ownerKeyOf({ kind: "area", id: world.into }))
    if (!destination) throw new Error("Expected the destination folder")
    const folderIn = async (name: string) =>
      str(at(await ok(full, "manage_folder", { action: "create", name: `${name} ${world.tag}`, parent: destination.id }), "folder", "id"))
    const nested = await folderIn("Rows")
    const binnedNested = await folderIn("Old rows")
    await ok(full, "trash_item", { kind: "folder", ref: binnedNested, action: "delete" })
    await deleteFolder(useCaseContext, { id: destination.id })

    const preview = await call(full, "delete_permanently", world.args)
    const reviveStep = async () =>
      (await planAreaDeletion(useCaseContext, { id: world.source, intoAreaId: world.into })).folderSteps.find(
        (step) => step.id === destination.id
      )
    expect(await reviveStep()).toEqual(
      expect.objectContaining({
        operation: "revive",
        markedFolderIds: [nested],
        keptFolderIds: [binnedNested],
        markedDocumentIds: [],
        keptDocumentIds: [restored, kept].sort(),
      })
    )

    expect(await restoreDocument(useCaseContext, { id: restored })).toBe(true)
    const stale = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(await areaLives(world.source)).toBe(true)
    expect(await reviveStep()).toEqual(
      expect.objectContaining({ markedDocumentIds: [restored], keptDocumentIds: [kept] })
    )

    await ok(full, "delete_permanently", { ...world.args, confirm: true, confirmationToken: str(stale.data.confirmationToken) })
    const { repos } = useCaseContext
    expect(await repos.folders.byId(destination.id)).not.toBeNull()
    expect(await repos.folders.byId(nested)).toBeNull()
    expect(await repos.folders.byId(binnedNested)).toBeNull()
    expect(await repos.documents.byId(restored)).toBeNull()
    expect(await repos.documents.byId(kept)).toBeNull()
  })

  it("leaves a binned or missing destination alone when nothing moves into it", async () => {
    const full = await connect()
    const { repos } = useCaseContext
    const areaFolderOf = async (id: string) => {
      const folder = await repos.folders.byOwner(ownerKeyOf({ kind: "area", id }))
      if (!folder) throw new Error("Expected an area folder")
      return folder
    }
    const binnedNoteIn = async (area: string, title: string) => {
      const note = str(at(await ok(full, "save_document", { title, owner: { kind: "area", ref: area } }), "document", "id"))
      await ok(full, "trash_item", { kind: "document", ref: note, action: "delete" })
    }

    const empty = (await createArea(useCaseContext, { name: "Hollow", key: "HLW", color: "chart-1" })).id
    const binnedInto = (await createArea(useCaseContext, { name: "Burrow", key: "BRW", color: "chart-2" })).id
    await binnedNoteIn(empty, "Hollow scrap")
    const emptyFolder = await areaFolderOf(empty)
    await binnedNoteIn(binnedInto, "Burrow scrap")
    const binnedFolder = await areaFolderOf(binnedInto)
    await deleteFolder(useCaseContext, { id: binnedFolder.id })
    const preview = await call(full, "delete_permanently", { kind: "area", ref: "Hollow", intoArea: "Burrow" })
    expect(preview.data.nextStep).toContain(
      'Tell the user: 0 activities and 0 documents will move to Burrow; the "Hollow" folder will go to the bin; 0 attached notes will lose the link to Hollow;'
    )
    const trashing = await planAreaDeletion(useCaseContext, { id: empty, intoAreaId: binnedInto })
    expect(trashing).toMatchObject({ folderSteps: [], destination: null, destinationActivities: null })
    expect(trashing.folderChanges).toEqual([expect.objectContaining({ id: emptyFolder.id, change: "trash", rekeyed: null })])
    await deleteArea(useCaseContext, { id: empty, intoAreaId: binnedInto, expectedPlan: trashing })
    expect(await repos.folders.byId(binnedFolder.id)).toBeNull()
    expect(await repos.folders.byId(emptyFolder.id)).toBeNull()

    const renamed = (await createArea(useCaseContext, { name: "Thicket", key: "THK", color: "chart-3" })).id
    const bare = (await createArea(useCaseContext, { name: "Clearing", key: "CLR", color: "chart-4" })).id
    await ok(full, "save_document", { title: "Thicket map", owner: { kind: "area", ref: renamed } })
    const renamedFolder = await areaFolderOf(renamed)
    await ok(full, "manage_folder", { action: "rename", folder: renamedFolder.id, name: "Thicket notes" })
    const releasing = await planAreaDeletion(useCaseContext, { id: renamed, intoAreaId: bare })
    expect(releasing).toMatchObject({ folderSteps: [], destination: null })
    expect(releasing.folderChanges).toEqual([
      expect.objectContaining({ id: renamedFolder.id, change: "release", toParentId: renamedFolder.parentId }),
    ])
    expect(releasing.documents).toEqual([expect.objectContaining({ stays: true })])
    await deleteArea(useCaseContext, { id: renamed, intoAreaId: bare, expectedPlan: releasing })
    expect(await repos.folders.existsIncludingDeleted(ownerFolderId(ownerKeyOf({ kind: "area", id: bare })))).toBe(false)
  })

  it("repoints binned folders inside a released area folder", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const binnedChild = str(at(await ok(full, "manage_folder", { action: "create", name: `Old beds ${world.tag}`, parent: world.areaFolder }), "folder", "id"))
    await deleteFolder(useCaseContext, { id: binnedChild })
    const preview = await call(full, "delete_permanently", world.args)
    const plan = await planAreaDeletion(useCaseContext, { id: world.source, intoAreaId: world.into })
    const released = plan.folderChanges.find((folder) => folder.id === world.areaFolder)
    expect(released?.change).toBe("release")
    expect(released?.rekeyed?.folderIds).toContain(binnedChild)

    await ok(full, "delete_permanently", { ...world.args, confirm: true, confirmationToken: str(preview.data.confirmationToken) })
    const { repos } = useCaseContext
    expect(await repos.folders.byId(binnedChild)).toBeNull()
    const releasedId = (await repos.folders.byIdIncludingDeleted(binnedChild))!.parentId
    expect(releasedId).not.toBe(world.areaFolder)
    expect(await repos.folders.byId(releasedId)).toMatchObject({ parentId: world.intoFolder, ownerKey: null })
  })

  const changes: [string, (full: Client, world: AreaWorld) => Promise<unknown>, { destinationFolder?: boolean }?][] = [
    ["rename the area folder", (full, world) =>
      ok(full, "manage_folder", { action: "rename", folder: world.areaFolder, name: `${world.tag} renamed` })],
    ["move the area folder", (_full, world) =>
      moveFolder(useCaseContext, { folderId: world.areaFolder, parentId: world.shelf })],
    ["rename an activity folder", (full, world) =>
      ok(full, "manage_folder", { action: "rename", folder: world.first.folder, name: "Dig renamed" })],
    ["move an activity folder", (_full, world) =>
      moveFolder(useCaseContext, { folderId: world.first.folder, parentId: world.shelf })],
    ["move the destination folder", (_full, world) =>
      moveFolder(useCaseContext, { folderId: world.intoFolder, parentId: world.shelf })],
    ["attach a note", async (full, world) => {
      const note = str(at(await ok(full, "save_document", { title: `Extra ${world.tag}` }), "document", "id"))
      await ok(full, "link_document", { action: "attach", document: note, owner: { kind: "area", ref: world.source } })
    }],
    ["detach a note", (full, world) =>
      ok(full, "link_document", { action: "detach", document: world.external, owner: { kind: "area", ref: world.source } })],
    ["attach a binned note", (_full, world) =>
      useCaseContext.repos.attachments.attach(world.spare, ownerKeyOf({ kind: "area", id: world.source }), parseUtc(now()))],
    ["detach a binned note", (_full, world) =>
      useCaseContext.repos.attachments.detach(world.binned, ownerKeyOf({ kind: "area", id: world.source }))],
    ["add an activity", (full, world) => ok(full, "save_activity", { title: `New ${world.tag}`, area: world.source })],
    ["remove an activity", (full, world) =>
      ok(full, "trash_item", { kind: "activity", ref: world.first.activity, action: "delete" })],
    ["bin the destination folder", (_full, world) => deleteFolder(useCaseContext, { id: world.intoFolder })],
    ["create and bin the destination folder", createAndBinDestination, { destinationFolder: false }],
    ["create and bin a note in a released folder", async (full, world) => {
      const note = str(at(await ok(full, "save_document", { title: `Stray ${world.tag}`, folder: world.areaFolder }), "document", "id"))
      await ok(full, "trash_item", { kind: "document", ref: note, action: "delete" })
    }],
    ["reorder a destination sibling", (full, world) =>
      ok(full, "manage_folder", { action: "reorder", folder: world.beds, after: world.paths })],
  ]

  it.each(changes)("voids a token when someone does this between preview and confirm: %s", async (_label, change, options) => {
    const full = await connect()
    const world = await buildAreaWorld(full, options)
    const preview = await call(full, "delete_permanently", world.args)
    expect(preview.data.error).toBe("CONFIRMATION_REQUIRED")
    await change(full, world)
    const stale = await confirmWith(full, world.args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(await areaLives(world.source)).toBe(true)
  })

  it("accepts a token for an unchanged area and leaves things where the plan said", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const stray = str(at(await ok(full, "save_document", { title: `Stray ${world.tag}`, folder: world.areaFolder }), "document", "id"))
    await ok(full, "trash_item", { kind: "document", ref: stray, action: "delete" })
    const preview = await call(full, "delete_permanently", world.args)
    const plan = await planAreaDeletion(useCaseContext, { id: world.source, intoAreaId: world.into })
    expect(plan.detached).toContainEqual({ documentId: world.binned, live: false })
    expect(plan.folderChanges.filter((folder) => folder.change === "follow")).toHaveLength(2)
    expect(plan.folderSteps.map((step) => step.operation)).toEqual(["create"])
    const released = plan.folderChanges.find((folder) => folder.id === world.areaFolder)
    expect(released).toMatchObject({ change: "release", toParentId: world.intoFolder })
    expect(released?.rekeyed?.documentIds).toContain(stray)

    await ok(full, "delete_permanently", { ...world.args, confirm: true, confirmationToken: str(preview.data.confirmationToken) })

    const { repos } = useCaseContext
    expect(await areaLives(world.source)).toBe(false)
    for (const planned of plan.activities) {
      expect(await repos.activities.byId(planned.id)).toMatchObject({ areaId: world.into, number: planned.toNumber })
    }
    const placed = indexFolders(await repos.folders.list())
    for (const folder of plan.folderChanges.filter((change) => change.change === "follow")) {
      expect(placed.get(folder.id)).toMatchObject({ name: folder.toName, parentId: folder.toParentId, sortKey: folder.toSortKey })
    }
    for (const step of plan.folderSteps) {
      expect(placed.get(step.id)).toMatchObject({ parentId: step.parentId, sortKey: step.sortKey })
    }
    const releasedRow = (await repos.documents.byIdIncludingDeleted(stray))!.folderId
    expect(placed.get(releasedRow)).toMatchObject({ parentId: world.intoFolder, sortKey: released?.toSortKey, ownerKey: null })
    expect(plan.destination?.folderId).toBe(world.intoFolder)
    for (const planned of plan.documents) {
      const document = await repos.documents.byId(planned.id)
      expect(isSameOrInside(document!.folderId, world.intoFolder, placed), planned.id).toBe(!planned.stays)
    }
    expect(await repos.attachments.forOwnerIncludingDeleted(ownerKeyOf({ kind: "area", id: world.source }))).toEqual([])
  })

  it("refuses a delete whose agreed plan no longer matches, changing nothing", async () => {
    const full = await connect()
    const world = await buildAreaWorld(full)
    const plan = await planAreaDeletion(useCaseContext, { id: world.source, intoAreaId: world.into })
    await moveFolder(useCaseContext, { folderId: world.intoFolder, parentId: world.shelf })
    await expect(
      deleteArea(useCaseContext, { id: world.source, intoAreaId: world.into, expectedPlan: plan })
    ).rejects.toMatchObject({ name: "ConflictError" })
    expect(await areaLives(world.source)).toBe(true)
    expect((await useCaseContext.repos.activities.byId(world.first.activity))?.areaId).toBe(world.source)
  })

  it("voids a type or field token when a different activity would lose it, even though the count matches", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Chore" })
    await ok(full, "save_activity_field", { name: "Effort", kind: "number", linkTypes: ["Chore"] })
    const sweep = str(at(await ok(full, "save_activity", { title: "Sweep", area: "Work", type: "Chore", fields: { Effort: 2 } }), "activity", "id"))
    const mop = str(at(await ok(full, "save_activity", { title: "Mop", area: "Work", type: "Chore" }), "activity", "id"))

    const field = await call(full, "delete_permanently", { kind: "activity_field", ref: "Effort" })
    expect(field.data.impact).toEqual({ valueCount: 1, binnedValues: 0, types: 1 })
    await ok(full, "save_activity", { id: sweep, fields: { Effort: null } })
    await ok(full, "save_activity", { id: mop, fields: { Effort: 3 } })
    const staleField = await call(full, "delete_permanently", {
      kind: "activity_field",
      ref: "Effort",
      confirm: true,
      confirmationToken: str(field.data.confirmationToken),
    })
    expect(staleField.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(staleField.data.impact).toEqual(field.data.impact)

    await ok(full, "save_activity", { id: mop, type: null })
    const type = await call(full, "delete_permanently", { kind: "activity_type", ref: "Chore" })
    expect(type.data.impact).toMatchObject({ activityCount: 1 })
    await ok(full, "save_activity", { id: sweep, type: null })
    await ok(full, "save_activity", { id: mop, type: "Chore" })
    const staleType = await call(full, "delete_permanently", {
      kind: "activity_type",
      ref: "Chore",
      confirm: true,
      confirmationToken: str(type.data.confirmationToken),
    })
    expect(staleType.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(staleType.data.impact).toEqual(type.data.impact)
    expect((await useCaseContext.repos.activityTypes.list()).map((row) => row.name)).toContain("Chore")
    expect((await useCaseContext.repos.activityFields.list()).map((row) => row.name)).toContain("Effort")
  })

  it("voids a field token when a stored value is replaced after the preview", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Errand" })
    await ok(full, "save_activity_field", { name: "Grit", kind: "number", linkTypes: ["Errand"] })
    const shop = str(at(await ok(full, "save_activity", { title: "Shop", area: "Work", type: "Errand", fields: { Grit: 2 } }), "activity", "id"))
    const args = { kind: "activity_field", ref: "Grit" }
    const preview = await call(full, "delete_permanently", args)
    await ok(full, "save_activity", { id: shop, fields: { Grit: 5 } })

    const stale = await confirmWith(full, args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toEqual(preview.data.impact)
    expect((await useCaseContext.repos.activityFields.list()).map((row) => row.name)).toContain("Grit")
  })

  it("voids a field token when the field is renamed after the preview", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Hike" })
    const field = str(at(await ok(full, "save_activity_field", { name: "Pace", kind: "number", linkTypes: ["Hike"] }), "field", "id"))
    const args = { kind: "activity_field", ref: field }
    const preview = await call(full, "delete_permanently", args)
    await ok(full, "save_activity_field", { field, name: "Speed" })

    const stale = await confirmWith(full, args, str(preview.data.confirmationToken))
    expect(stale.data.error).toBe("CONFIRMATION_REQUIRED")
    expect(stale.data.impact).toEqual(preview.data.impact)
    expect((await useCaseContext.repos.activityFields.byId(field))?.name).toBe("Speed")
  })

  it("says how many values on binned activities a field delete removes", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Climb" })
    await ok(full, "save_activity_field", { name: "Grade", kind: "number", linkTypes: ["Climb"] })
    await ok(full, "save_activity", { title: "Crag", area: "Work", type: "Climb", fields: { Grade: 6 } })
    const binned = str(at(await ok(full, "save_activity", { title: "Boulder", area: "Work", type: "Climb", fields: { Grade: 4 } }), "activity", "id"))
    await ok(full, "trash_item", { kind: "activity", ref: binned, action: "delete" })

    const preview = await call(full, "delete_permanently", { kind: "activity_field", ref: "Grade" })
    expect(preview.data.impact).toEqual({ valueCount: 1, binnedValues: 1, types: 1 })
    expect(preview.data.nextStep).toContain(
      "Tell the user: Grade will be removed from 1 type; 1 stored Grade value will be lost, plus 1 value on binned activities."
    )
  })

  it("says how many types lose a field even when no values are stored", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Kayak" })
    await ok(full, "save_activity_type", { name: "Canoe" })
    await ok(full, "save_activity_field", { name: "Paddle", kind: "number", linkTypes: ["Kayak", "Canoe"] })

    const preview = await call(full, "delete_permanently", { kind: "activity_field", ref: "Paddle" })
    expect(preview.data.impact).toEqual({ valueCount: 0, binnedValues: 0, types: 2 })
    expect(preview.data.nextStep).toContain("Tell the user: Paddle will be removed from 2 types; no Paddle values are stored.")
  })

  it("refuses to preview deleting a type that has subtypes", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Sport" })
    await ok(full, "save_activity_type", { name: "Tennis", parent: "Sport" })

    const refused = await call(full, "delete_permanently", { kind: "activity_type", ref: "Sport" })
    expect(refused.data).toMatchObject({ error: "CONFLICT", message: "Move or delete the subtypes of Sport first." })
    expect(refused.data.confirmationToken).toBeUndefined()
    expect((await useCaseContext.repos.activityTypes.list()).map((row) => row.name)).toContain("Sport")
  })

  it("says how many binned activities a type delete leaves untyped", async () => {
    const full = await connect()
    await ok(full, "save_activity_type", { name: "Stretch" })
    const binned = str(at(await ok(full, "save_activity", { title: "Lunge", area: "Work", type: "Stretch" }), "activity", "id"))
    await ok(full, "trash_item", { kind: "activity", ref: binned, action: "delete" })

    const preview = await call(full, "delete_permanently", { kind: "activity_type", ref: "Stretch" })
    expect(preview.data.impact).toEqual({ activityCount: 0, binnedActivities: 1, subtypes: 0 })
    expect(preview.data.nextStep).toContain(
      "Tell the user: 1 binned activity uses Stretch and will come back untyped if restored."
    )
    await ok(full, "delete_permanently", { kind: "activity_type", ref: "Stretch", confirm: true, confirmationToken: str(preview.data.confirmationToken) })
    await ok(full, "trash_item", { kind: "activity", ref: binned, action: "restore" })
    expect((await useCaseContext.repos.activities.byId(binned))?.typeId).toBeNull()
  })

  it("refuses to confirm without a signing secret, and a token signed with another secret", async () => {
    const unsigned = await connect(fullScope, { confirmationSecret: undefined })
    const refused = await call(unsigned, "delete_permanently", { kind: "activity_type", ref: "Task" })
    expect(refused.data.error).toBe("CONFIRMATION_UNAVAILABLE")

    const other = await connect(fullScope, { confirmationSecret: "another-secret" })
    const preview = await call(other, "delete_permanently", { kind: "activity_type", ref: "Task" })
    const full = await connect()
    const crossed = await call(full, "delete_permanently", {
      kind: "activity_type",
      ref: "Task",
      confirm: true,
      confirmationToken: str(preview.data.confirmationToken),
    })
    expect(crossed.data.error).toBe("CONFIRMATION_REQUIRED")
    expect((await useCaseContext.repos.activityTypes.list()).map((type) => type.name)).toContain("Task")
  })
})

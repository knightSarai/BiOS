import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))
const EVAL_EMAIL = "eval@example.com"
const EVAL_PASSWORD = "eval-password-123"
const WORKSPACE_SLUG = "eval-personal"
const WORKSPACE_NAME = "Eval Personal"
const TIMEZONE = "Australia/Brisbane"
const DRAWING_ID = "eval-sketch-1"
const SEEDED_ENTRIES = [
  "app.db",
  "app.db-wal",
  "app.db-shm",
  "workspaces",
  "telemetry.jsonl",
  "keys.json",
]

const usage = `Usage: tsx scripts/mcp-eval/seed-eval-workspace.ts [--dir .mcp-eval] [--port 3000] [--reset]`

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    port: { type: "string", default: "3000" },
    reset: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
})

if (values.help) {
  console.log(usage)
  process.exit(0)
}

if (!/^\d{2,5}$/.test(values.port)) {
  console.error(`--port must be a number, not "${values.port}".`)
  process.exit(1)
}
const devOrigin = `http://localhost:${values.port}`

// pnpm runs package scripts from the package folder; INIT_CWD is where the command was typed.
const invokedFrom = process.env.INIT_CWD ?? process.cwd()
const evalDir = values.dir
  ? isAbsolute(values.dir)
    ? values.dir
    : resolve(invokedFrom, values.dir)
  : join(REPO_ROOT, ".mcp-eval")

const paths = {
  app: join(evalDir, "app.db"),
  workspaces: join(evalDir, "workspaces"),
  telemetry: join(evalDir, "telemetry.jsonl"),
  keys: join(evalDir, "keys.json"),
}

if (existsSync(paths.app)) {
  if (!values.reset) {
    console.error(`${evalDir} is already seeded. Pass --reset to wipe and reseed it.`)
    process.exit(1)
  }
  for (const entry of SEEDED_ENTRIES) {
    rmSync(join(evalDir, entry), { recursive: true, force: true })
  }
}
mkdirSync(paths.workspaces, { recursive: true })

// The auth and app modules open their databases on import, so the paths go in before any import.
delete process.env.AUTH_DATABASE_PATH
process.env.APP_DATABASE_PATH = paths.app
process.env.WORKSPACE_DATABASES_DIR = paths.workspaces
process.env.BETTER_AUTH_URL ??= devOrigin
process.env.LOG_DISABLED ??= "true"
for (const key of ["TURSO_ORGANIZATION", "TURSO_API_TOKEN", "TURSO_GROUP", "TURSO_USE_TURSODB"]) {
  delete process.env[key]
}

const { migrateAuthDb } = await import("@knight-os/auth/db/migrate")
const { migrateAppDb } = await import("@knight-os/server/db/migrate")
await migrateAuthDb(paths.app)
await migrateAppDb(paths.app)

const { auth } = await import("@knight-os/auth")
const { findUserById } = await import("@knight-os/auth/data-access")
const { createMcpApiKey } = await import("@knight-os/auth/services")
const { getAppDb } = await import("@knight-os/server/db")
const { createLogger } = await import("@knight-os/server/services")
const { createWorkspace } = await import("@knight-os/server/use-cases")
const { createWorkspaceRegistry } = await import("@knight-os/server/db/workspace-registry")
const { appendContent, base64ToBytes, bytesToBase64, createUseCaseContext, loadContent, uuidV7 } =
  await import("@knight-os/data")
const { applyChanges, ensureDrawing } = await import("@knight-os/drawing")
const { createBiosMcpServer } = await import("@knight-os/mcp")
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
const Y = await import("yjs")

type Json = Record<string, unknown>

const stringAt = (value: unknown, ...path: string[]): string => {
  let current = value
  for (const key of path) {
    current = typeof current === "object" && current !== null ? new Map(Object.entries(current)).get(key) : undefined
  }
  if (typeof current !== "string") throw new Error(`Expected a string at ${path.join(".")}`)
  return current
}

const created = await auth.api.createUser({
  body: { name: "Eval", email: EVAL_EMAIL, password: EVAL_PASSWORD, role: "user" },
})
const user = await findUserById(created.user.id)
if (!user) throw new Error(`User ${EVAL_EMAIL} was not stored`)

const registry = createWorkspaceRegistry({ dataDir: paths.workspaces })
const workspace = await createWorkspace(
  { user, db: await getAppDb(), workspaceRegistry: registry, headers: new Headers(), logger: createLogger({ enabled: false }) },
  {
    name: WORKSPACE_NAME,
    slug: WORKSPACE_SLUG,
    ownerEmail: EVAL_EMAIL,
    general: { timezone: TIMEZONE, dateOrder: "YMD", dateSeparator: "-" },
  }
)

const lease = await registry.acquire(workspace.id)
const useCaseContext = createUseCaseContext({
  workspaceId: workspace.id,
  db: lease.database.db,
  withTransaction: lease.database.withTransaction,
})

const server = createBiosMcpServer({
  user: { id: user.id, name: user.name, email: user.email },
  workspace: { id: workspace.id, name: WORKSPACE_NAME, slug: workspace.slug },
  role: "owner",
  scope: {
    workspaceId: workspace.id,
    permission: "write",
    areaIds: "all",
    includeGoals: true,
    includeDailyNotes: true,
    includeNotebook: true,
    manageSchema: true,
  },
  useCaseContext,
  appBaseUrl: devOrigin,
  timezone: TIMEZONE,
  getDailyNoteFormat: async () => ({ dateOrder: "YMD", dateSeparator: "-" }),
})
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
await server.connect(serverTransport)
const client = new Client({ name: "mcp-eval-seed", version: "1.0.0" })
await client.connect(clientTransport)

const tool = async (name: string, args: Json = {}): Promise<unknown> => {
  const result = await client.callTool({ name, arguments: args })
  const content = (result as { content?: { text?: string }[] }).content ?? []
  const text = content.map((item) => item.text ?? "").join("")
  if (result.isError === true) throw new Error(`${name} failed: ${text}`)
  const parsed: unknown = JSON.parse(text)
  return parsed
}

const fitness = await tool("save_area", { name: "Fitness", key: "FIT", color: "#6f9e6e" })
await tool("save_area", { name: "Work", key: "WORK", color: "#4f86b8" })
await tool("save_area", { name: "Personal", key: "PER", color: "#a68fd8" })

await tool("save_activity_type", { name: "Workout" })
await tool("save_activity_type", { name: "Task" })
await tool("save_activity_field", {
  name: "Muscle Group",
  kind: "choice",
  options: { set: ["Push", "Pull", "Legs", "Full Body"] },
  linkTypes: ["Workout"],
})
await tool("save_activity_field", { name: "Weight (kg)", kind: "number", linkTypes: ["Workout"] })
await tool("save_activity_field", { name: "Reps", kind: "number", linkTypes: ["Workout"] })

const exercise = (title: string, weight: number, reps: number) => ({
  title,
  type: "Workout",
  status: "done",
  fields: { "Weight (kg)": weight, Reps: reps },
})
const workout = await tool("save_activity", {
  title: "Upper Body Push",
  area: "Fitness",
  type: "Workout",
  status: "done",
  dueDate: "-P2D",
  fields: { "Muscle Group": "Push" },
  children: [
    {
      ...exercise("Bench Press", 60, 8),
      series: { repeat: 3, gap: { title: "Rest", durationSeconds: 60 } },
    },
    exercise("Overhead Press", 40, 10),
    exercise("Tricep Pushdown", 25, 12),
  ],
  logged: [{ durationMinutes: 50, endedAt: "-P2D" }],
})
const roadmap = await tool("save_activity", {
  title: "Ship Q4 roadmap",
  area: "Work",
  type: "Task",
  dueDate: "+P3D",
})
await tool("save_goal", { title: "Run a Half Marathon", status: "active" })

const note = await tool("get_or_create_daily_note", { date: "today" })
const noteId = stringAt(note, "document", "id")
const noteDate = stringAt(note, "date")
const workoutKey = stringAt(workout, "activity", "key")
const roadmapKey = stringAt(roadmap, "activity", "key")
await tool("save_document", {
  document: noteId,
  content: [
    "Slept well and woke up before the alarm. Planning a pull session after work.",
    "",
    `<bios-drawing id="${DRAWING_ID}" />`,
  ].join("\n"),
})

const drawingOwner = { kind: "document" as const, id: noteId }
const loaded = await loadContent(useCaseContext, { owner: drawingOwner })
const ydoc = new Y.Doc()
if (!loaded.unchanged) Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
const stateBefore = Y.encodeStateVector(ydoc)
const shapeBase = { stroke: "foreground", width: 2, dashed: false, rough: false } as const
applyChanges(
  ensureDrawing(ydoc, DRAWING_ID),
  [
    {
      type: "add",
      shape: { ...shapeBase, id: "box-plan", z: 1, kind: "rect", x: 40, y: 40, w: 160, h: 64, fill: null, label: "Pull day" },
    },
    {
      type: "add",
      shape: { ...shapeBase, id: "box-run", z: 2, kind: "ellipse", x: 280, y: 40, w: 160, h: 64, fill: null, label: "Easy run" },
    },
    {
      type: "add",
      shape: {
        ...shapeBase,
        id: "arrow-plan-run",
        z: 3,
        kind: "arrow",
        start: { shapeId: "box-plan", x: 200, y: 72 },
        end: { shapeId: "box-run", x: 280, y: 72 },
        label: "",
      },
    },
  ],
  null
)
await appendContent(useCaseContext, {
  id: uuidV7(),
  owner: drawingOwner,
  update: bytesToBase64(Y.encodeStateAsUpdateV2(ydoc, stateBefore)),
})
ydoc.destroy()

await client.close()
await server.close()
lease.release()
await registry.closeAll()

const mint = async (name: string, scope: Parameters<typeof createMcpApiKey>[0]["scope"]) => {
  const key = await createMcpApiKey({ userId: user.id, name, scope })
  return { id: key.id, name: key.name, key: key.key, scope: key.scope }
}

const keys = {
  full: await mint("Eval full", { workspaceId: workspace.id, permission: "write", areaIds: "all" }),
  fitnessOnly: await mint("Eval fitness only", {
    workspaceId: workspace.id,
    permission: "write",
    areaIds: [stringAt(fitness, "area", "id")],
  }),
  readOnly: await mint("Eval read only", { workspaceId: workspace.id, permission: "read", areaIds: "all" }),
}

const endpoint = `${devOrigin}/api/mcp`
writeFileSync(
  paths.keys,
  `${JSON.stringify(
    {
      endpoint,
      user: { email: EVAL_EMAIL, password: EVAL_PASSWORD },
      workspace: { id: workspace.id, slug: workspace.slug, name: WORKSPACE_NAME, timezone: TIMEZONE },
      seeded: {
        workout: workoutKey,
        workActivity: roadmapKey,
        dailyNote: { id: noteId, date: noteDate, drawingId: DRAWING_ID },
      },
      keys,
    },
    null,
    2
  )}\n`
)

const devCommand = [
  `APP_DATABASE_PATH=${paths.app}`,
  `WORKSPACE_DATABASES_DIR=${paths.workspaces}`,
  `MCP_TELEMETRY_LOG=${paths.telemetry}`,
  "TURSO_ORGANIZATION= TURSO_API_TOKEN=",
  `PORT=${values.port}`,
  `BETTER_AUTH_URL=${devOrigin}`,
  `pnpm --filter @knight-os/web exec vite dev --port ${values.port}`,
].join(" \\\n  ")

console.log(`Seeded ${WORKSPACE_NAME} (${workspace.slug}) in ${evalDir}

  Sign in   ${EVAL_EMAIL} / ${EVAL_PASSWORD}
  Areas     Fitness (FIT), Work (WORK), Personal (PER)
  Types     Workout [Muscle Group, Weight (kg), Reps], Task
  Workout   ${workoutKey} Upper Body Push, ${roadmapKey} Ship Q4 roadmap
  Goal      Run a Half Marathon
  Daily     ${noteDate} with drawing ${DRAWING_ID}
  Keys      ${paths.keys}
    full         ${keys.full.key}
    fitnessOnly  ${keys.fitnessOnly.key}
    readOnly     ${keys.readOnly.key}

Start bios against it:

  ${devCommand}

MCP endpoint: ${endpoint}  (Authorization: Bearer <key>, optional x-mcp-scenario: <id>)
Compact mode: ${endpoint}?mode=compact`)

import { parseArgs } from "node:util"
import { parseUtc } from "@knight-os/core/datetime"
import { findUserByEmail } from "#data-access/users"
import { getWorkspaceBySlug } from "#data-access/workspaces"
import { createMcpApiKey, mcpKeyScopeSchema } from "#services/mcp-api-keys"

const usage = `Usage: pnpm --filter @knight-os/auth mint-mcp-key \\
  --email <email> --workspace <slug> --name <key name> \\
  [--permission read|write] [--areas all|<areaId,areaId>] \\
  [--include-goals] [--include-daily-notes] [--include-notebook] [--manage-schema] \\
  [--expires-in <days>]`

const DAY_SECONDS = 24 * 60 * 60

const { values } = parseArgs({
  options: {
    email: { type: "string" },
    workspace: { type: "string" },
    name: { type: "string" },
    permission: { type: "string", default: "read" },
    areas: { type: "string", default: "all" },
    "include-goals": { type: "boolean", default: false },
    "include-daily-notes": { type: "boolean", default: false },
    "include-notebook": { type: "boolean", default: false },
    "manage-schema": { type: "boolean" },
    "expires-in": { type: "string" },
  },
})

if (!values.email || !values.workspace || !values.name) {
  console.error(usage)
  process.exit(1)
}

const expiresInDays = values["expires-in"] === undefined ? null : Number(values["expires-in"])
if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && expiresInDays >= 1 && expiresInDays <= 365)) {
  console.error("--expires-in takes a whole number of days from 1 to 365.")
  process.exit(1)
}

const user = await findUserByEmail(values.email)
if (!user) {
  console.error(`No user with email ${values.email}`)
  process.exit(1)
}

const workspace = await getWorkspaceBySlug(values.workspace)
if (!workspace) {
  console.error(`No workspace with address ${values.workspace}`)
  process.exit(1)
}

const scope = mcpKeyScopeSchema.safeParse({
  workspaceId: workspace.id,
  permission: values.permission,
  areaIds:
    values.areas === "all"
      ? "all"
      : values.areas
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
  includeGoals: values["include-goals"],
  includeDailyNotes: values["include-daily-notes"],
  includeNotebook: values["include-notebook"],
  manageSchema: values["manage-schema"],
})

if (!scope.success) {
  console.error(scope.error.issues.map((issue) => issue.message).join("\n"))
  process.exit(1)
}

const created = await createMcpApiKey({
  userId: user.id,
  name: values.name,
  scope: scope.data,
  ...(expiresInDays === null ? {} : { expiresIn: expiresInDays * DAY_SECONDS }),
})

console.log(`Minted "${created.name}" (${created.id}) for ${workspace.slug}`)
console.log(JSON.stringify(created.scope, null, 2))
if (created.expiresAt) console.log(`Expires ${parseUtc(created.expiresAt)}`)
console.log(`\n${created.key}\n\nStore it now; it cannot be shown again.`)

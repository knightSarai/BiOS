import { parseArgs } from "node:util"
import { findUserByEmail } from "#data-access/users"
import { getWorkspaceBySlug } from "#data-access/workspaces"
import { revokeMcpApiKey } from "#services/mcp-api-keys"

const usage = `Usage: pnpm --filter @knight-os/auth revoke-mcp-key \\
  --email <email> --workspace <slug> --key <key id>`

const { values } = parseArgs({
  options: {
    email: { type: "string" },
    workspace: { type: "string" },
    key: { type: "string" },
  },
})

if (!values.email || !values.workspace || !values.key) {
  console.error(usage)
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

const revoked = await revokeMcpApiKey({ userId: user.id, workspaceId: workspace.id, keyId: values.key })
if (!revoked) {
  console.error(`No MCP key ${values.key} for ${values.email} in ${workspace.slug}`)
  process.exit(1)
}

console.log(`Revoked ${values.key} for ${workspace.slug}; agents using it are refused from now on.`)

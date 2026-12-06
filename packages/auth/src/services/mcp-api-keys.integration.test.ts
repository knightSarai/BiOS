import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { betterAuth } from "better-auth"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { now, oneMillisecondBefore } from "@knight-os/core/datetime"
import { buildAuthOptions } from "#auth"
import { createAuthDb } from "#db"
import { migrateAuthDb } from "#db/migrate"
import { apikeys, members, users } from "#db/schema"
import {
  createMcpApiKey,
  listMcpApiKeys,
  McpKeyWorkspaceAccessError,
  revokeMcpApiKey,
  verifyMcpApiKey,
} from "./mcp-api-keys"

const setup = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "knight-os-mcp-keys-")), "auth.db")
  await migrateAuthDb(path)
  const database = createAuthDb({ localPath: path })
  const authInstance = betterAuth(buildAuthOptions(database))
  const deps = { authInstance, database }

  const createUser = async (email: string) => {
    const { user } = await authInstance.api.createUser({
      body: { name: email.split("@")[0] ?? email, email, password: "correct-horse-battery" },
    })
    return user
  }

  const createWorkspace = async (slug: string, ownerId: string) => {
    const workspace = await authInstance.api.createOrganization({
      body: { name: slug, slug, userId: ownerId },
    })
    if (!workspace) throw new Error(`Workspace ${slug} was not created`)
    return workspace
  }

  const user = await createUser("knight@example.test")
  const workspace = await createWorkspace("knight-life", user.id)

  return { database, deps, user, workspace, createUser, createWorkspace }
}

describe("createMcpApiKey + verifyMcpApiKey", () => {
  it("creates an all-areas key that verifies with every flag on", async () => {
    const { deps, user, workspace } = await setup()

    const created = await createMcpApiKey(
      {
        userId: user.id,
        name: "Claude desktop",
        scope: { workspaceId: workspace.id, permission: "write", areaIds: "all" },
      },
      deps
    )

    expect(created.key.startsWith("bios_")).toBe(true)
    expect(created.prefix).toBe("bios_")
    expect(created.scope).toEqual({
      workspaceId: workspace.id,
      permission: "write",
      areaIds: "all",
      includeGoals: true,
      includeDailyNotes: true,
      includeNotebook: true,
      manageSchema: true,
    })

    const verified = await verifyMcpApiKey(created.key, deps)
    expect(verified).toEqual({
      keyId: created.id,
      name: "Claude desktop",
      userId: user.id,
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      role: "owner",
      scope: created.scope,
      user: expect.objectContaining({ id: user.id, email: user.email }),
    })
  })

  it("round-trips an area-scoped read key with its defaults", async () => {
    const { deps, user, workspace } = await setup()

    const created = await createMcpApiKey(
      {
        userId: user.id,
        name: "Fitness coach",
        scope: {
          workspaceId: workspace.id,
          permission: "read",
          areaIds: ["area-fit"],
          includeDailyNotes: true,
        },
      },
      deps
    )

    const verified = await verifyMcpApiKey(created.key, deps)
    expect(verified?.scope).toEqual({
      workspaceId: workspace.id,
      permission: "read",
      areaIds: ["area-fit"],
      includeGoals: false,
      includeDailyNotes: true,
      includeNotebook: false,
      manageSchema: false,
    })
  })

  it("keeps verifying past Better Auth's default rate limit", async () => {
    const { deps, user, workspace } = await setup()
    const { key } = await createMcpApiKey(
      {
        userId: user.id,
        name: "Agent loop",
        scope: { workspaceId: workspace.id, permission: "read", areaIds: "all" },
      },
      deps
    )

    for (let i = 0; i < 15; i++) {
      expect(await verifyMcpApiKey(key, deps)).not.toBeNull()
    }
  })

  it("refuses to mint a key for a workspace the user is not in", async () => {
    const { deps, createUser, createWorkspace, user } = await setup()
    const stranger = await createUser("stranger@example.test")
    const otherWorkspace = await createWorkspace("elsewhere", stranger.id)

    await expect(
      createMcpApiKey(
        {
          userId: user.id,
          name: "Sneaky",
          scope: { workspaceId: otherWorkspace.id, permission: "read", areaIds: "all" },
        },
        deps
      )
    ).rejects.toBeInstanceOf(McpKeyWorkspaceAccessError)
  })

  it("rejects invalid, tampered, revoked and expired keys", async () => {
    const { database, deps, user, workspace } = await setup()
    const scope = { workspaceId: workspace.id, permission: "read", areaIds: "all" } as const
    const revoked = await createMcpApiKey({ userId: user.id, name: "Revoked", scope }, deps)
    const expired = await createMcpApiKey({ userId: user.id, name: "Expired", scope }, deps)
    const tamperable = await createMcpApiKey({ userId: user.id, name: "Tampered", scope }, deps)

    expect(await verifyMcpApiKey("bios_not-a-real-key", deps)).toBeNull()
    expect(await verifyMcpApiKey("", deps)).toBeNull()

    const lastChar = tamperable.key.at(-1) === "a" ? "b" : "a"
    expect(await verifyMcpApiKey(tamperable.key.slice(0, -1) + lastChar, deps)).toBeNull()

    expect(
      await revokeMcpApiKey(
        { userId: user.id, workspaceId: workspace.id, keyId: revoked.id },
        deps
      )
    ).toBe(true)
    expect(await verifyMcpApiKey(revoked.key, deps)).toBeNull()

    await database
      .update(apikeys)
      .set({ expiresAt: oneMillisecondBefore(now()) })
      .where(eq(apikeys.id, expired.id))
    expect(await verifyMcpApiKey(expired.key, deps)).toBeNull()

    expect(await verifyMcpApiKey(tamperable.key, deps)).not.toBeNull()
  })

  it("rejects a valid key once the user leaves the workspace", async () => {
    const { database, deps, user, workspace } = await setup()
    const { key } = await createMcpApiKey(
      {
        userId: user.id,
        name: "Leaver",
        scope: { workspaceId: workspace.id, permission: "write", areaIds: "all" },
      },
      deps
    )
    expect(await verifyMcpApiKey(key, deps)).not.toBeNull()

    await database.delete(members).where(eq(members.userId, user.id))

    expect(await verifyMcpApiKey(key, deps)).toBeNull()
  })

  it("rejects a valid key once the user is banned", async () => {
    const { database, deps, user, workspace } = await setup()
    const { key } = await createMcpApiKey(
      {
        userId: user.id,
        name: "Banned",
        scope: { workspaceId: workspace.id, permission: "write", areaIds: "all" },
      },
      deps
    )

    await database.update(users).set({ banned: true }).where(eq(users.id, user.id))

    expect(await verifyMcpApiKey(key, deps)).toBeNull()
  })

  it("rejects a key whose metadata is not an MCP scope", async () => {
    const { database, deps, user, workspace } = await setup()
    const { id, key } = await createMcpApiKey(
      {
        userId: user.id,
        name: "Mangled",
        scope: { workspaceId: workspace.id, permission: "read", areaIds: "all" },
      },
      deps
    )

    await database
      .update(apikeys)
      .set({ metadata: JSON.stringify({ workspaceId: workspace.id, permission: "admin" }) })
      .where(eq(apikeys.id, id))

    expect(await verifyMcpApiKey(key, deps)).toBeNull()
  })
})

describe("listMcpApiKeys + revokeMcpApiKey", () => {
  it("lists only the requested workspace's keys without secrets", async () => {
    const { deps, user, workspace, createWorkspace } = await setup()
    const second = await createWorkspace("second-life", user.id)

    const mine = await createMcpApiKey(
      {
        userId: user.id,
        name: "Here",
        scope: { workspaceId: workspace.id, permission: "read", areaIds: ["area-fit"] },
      },
      deps
    )
    await createMcpApiKey(
      {
        userId: user.id,
        name: "There",
        scope: { workspaceId: second.id, permission: "read", areaIds: "all" },
      },
      deps
    )

    const listed = await listMcpApiKeys({ userId: user.id, workspaceId: workspace.id }, deps)

    expect(listed.map((key) => key.id)).toEqual([mine.id])
    expect(listed[0]?.scope).toEqual(mine.scope)
    expect(listed[0]?.start).toBe(mine.start)
    expect(listed[0]).not.toHaveProperty("key")
    expect(JSON.stringify(listed)).not.toContain(mine.key)
  })

  it("revokes only keys matching both the user and the workspace", async () => {
    const { deps, user, workspace, createUser, createWorkspace } = await setup()
    const other = await createUser("other@example.test")
    const second = await createWorkspace("second-life", user.id)
    const scope = { workspaceId: workspace.id, permission: "read", areaIds: "all" } as const
    const created = await createMcpApiKey({ userId: user.id, name: "Keep", scope }, deps)

    expect(
      await revokeMcpApiKey(
        { userId: other.id, workspaceId: workspace.id, keyId: created.id },
        deps
      )
    ).toBe(false)
    expect(
      await revokeMcpApiKey(
        { userId: user.id, workspaceId: second.id, keyId: created.id },
        deps
      )
    ).toBe(false)
    expect(await verifyMcpApiKey(created.key, deps)).not.toBeNull()

    expect(
      await revokeMcpApiKey(
        { userId: user.id, workspaceId: workspace.id, keyId: created.id },
        deps
      )
    ).toBe(true)
    expect(await verifyMcpApiKey(created.key, deps)).toBeNull()
  })
})

describe("API-key HTTP endpoints", () => {
  const origin = "http://localhost:3000"

  const signedIn = async () => {
    const context = await setup()
    const response = await context.deps.authInstance.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ email: "knight@example.test", password: "correct-horse-battery" }),
      })
    )
    expect(response.status).toBe(200)
    const cookie = response.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ")
    const send = (method: "GET" | "POST", path: string, body?: unknown) =>
      context.deps.authInstance.handler(
        new Request(`${origin}${path}`, {
          method,
          headers: { "content-type": "application/json", origin, cookie },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
    return { ...context, send }
  }

  it("refuses every api-key endpoint to a signed-in session, however the path is spelled", async () => {
    const { deps, send, user, workspace } = await signedIn()
    expect((await send("GET", "/api/auth/get-session")).status).toBe(200)
    const scope = { workspaceId: workspace.id, permission: "write", areaIds: "all" } as const
    const existing = await createMcpApiKey({ userId: user.id, name: "Existing", scope }, deps)

    const calls: ["GET" | "POST", string, unknown?][] = [
      ["POST", "/api/auth/api-key/create", { name: "Self-minted", metadata: scope }],
      ["POST", "/api/auth/api-key/update", { keyId: existing.id, metadata: { ...scope, permission: "read" } }],
      ["GET", "/api/auth/api-key/list"],
      ["GET", `/api/auth/api-key/get?id=${existing.id}`],
      ["POST", "/api/auth/api-key/delete", { keyId: existing.id }],
      ["POST", "/api/auth/api-key/create/", { name: "Trailing slash", metadata: scope }],
      ["POST", "/api/auth/API-KEY/CREATE", { name: "Upper case", metadata: scope }],
      ["POST", "/api/auth/api-key/creat%65", { name: "Encoded", metadata: scope }],
      ["POST", "/api/auth//api-key/create", { name: "Double slash", metadata: scope }],
    ]
    for (const [method, path, body] of calls) {
      const response = await send(method, path, body)
      expect(response.status, `${method} ${path}`).toBe(404)
    }

    expect(await listMcpApiKeys({ userId: user.id, workspaceId: workspace.id }, deps)).toEqual([
      expect.objectContaining({ id: existing.id, name: "Existing", scope: expect.objectContaining({ permission: "write" }) }),
    ])
    expect(await verifyMcpApiKey(existing.key, deps)).not.toBeNull()
    expect(await revokeMcpApiKey({ userId: user.id, workspaceId: workspace.id, keyId: existing.id }, deps)).toBe(true)
  })

  it("does not turn an API key into a session", async () => {
    const { deps, user, workspace } = await setup()
    const { key } = await createMcpApiKey(
      {
        userId: user.id,
        name: "Not a session",
        scope: { workspaceId: workspace.id, permission: "write", areaIds: "all" },
      },
      deps
    )
    const session = await deps.authInstance.api.getSession({
      headers: new Headers({ "x-api-key": key }),
    })
    expect(session).toBeNull()
  })
})

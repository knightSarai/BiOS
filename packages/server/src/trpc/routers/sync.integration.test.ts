import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { auth } from "@knight-os/auth"
import { createWorkspaceForOwner } from "@knight-os/auth/services"
import { now, parseUtc, secondsBetween } from "@knight-os/core/datetime"
import { createTestUser, sessionHeaders } from "#db/test-users"
import { createFakeTursoCloud } from "#db/test-turso-cloud"
import { tursoDbNameFor } from "#db/turso-platform"
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import { createTRPCContext } from "#trpc/context"
import { createCallerFactory } from "#trpc/init"
import { appRouter } from "#trpc/router"

const createCaller = createCallerFactory(appRouter)

const registries: WorkspaceRegistry[] = []

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.closeAll()))
})

const localRegistry = () => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  registries.push(registry)
  return registry
}

const cloudRegistry = () => {
  const cloud = createFakeTursoCloud()
  const registry = createWorkspaceRegistry({
    turso: { platform: cloud.platform, connect: cloud.connect },
  })
  registries.push(registry)
  return { registry, cloud }
}

const unique = () => crypto.randomUUID().slice(0, 8)

const createOwnerWithWorkspace = async (label: string) => {
  const suffix = unique()
  const user = await createTestUser(`${label}-${suffix}@example.test`)
  const workspace = await createWorkspaceForOwner({
    name: `${label} ${suffix}`,
    slug: `${label}-${suffix}`,
    ownerId: user.id,
  })
  return { user, workspace }
}

const addMember = async (
  workspaceId: string,
  label: string,
  role: "admin" | "member"
) => {
  const user = await createTestUser(`${label}-${unique()}@example.test`)
  await auth.api.addMember({
    body: { userId: user.id, role, organizationId: workspaceId },
  })
  return user
}

const callerFor = async (email: string, workspaceRegistry: WorkspaceRegistry) => {
  const headers = await sessionHeaders(email)
  const session = await auth.api.getSession({ headers })
  if (!session) throw new Error(`No session for ${email}`)
  return createCaller(
    createTRPCContext({
      headers,
      session: session.session,
      user: session.user,
      workspaceRegistry,
    })
  )
}

describe("sync.credentials", () => {
  it("rejects a signed-out caller", async () => {
    const { workspace } = await createOwnerWithWorkspace("sync-signed-out")
    const { registry, cloud } = cloudRegistry()
    const caller = createCaller(
      createTRPCContext({
        headers: new Headers(),
        session: null,
        user: null,
        workspaceRegistry: registry,
      })
    )

    await expect(
      caller.sync.credentials({ workspace: workspace.slug })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(cloud.calls.databaseTokens).toEqual([])
  })

  it("hides a workspace the caller is not a member of", async () => {
    const { workspace } = await createOwnerWithWorkspace("sync-owned")
    const outsider = await createTestUser(`sync-outsider-${unique()}@example.test`)
    const { registry, cloud } = cloudRegistry()
    const caller = await callerFor(outsider.email, registry)

    await expect(
      caller.sync.credentials({ workspace: workspace.slug })
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Workspace not found" })
    expect(cloud.calls.ensureDatabase).toEqual([])
    expect(cloud.calls.databaseTokens).toEqual([])
  })

  it("answers BAD_REQUEST when the server stores workspaces in local files", async () => {
    const { user, workspace } = await createOwnerWithWorkspace("sync-local")
    const caller = await callerFor(user.email, localRegistry())

    await expect(
      caller.sync.credentials({ workspace: workspace.slug })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Cloud sync is not configured on this server",
    })
  })

  it("mints credentials for the member's workspace database in Cloud mode", async () => {
    const { user, workspace } = await createOwnerWithWorkspace("sync-cloud")
    const { registry, cloud } = cloudRegistry()
    const caller = await callerFor(user.email, registry)
    const dbName = tursoDbNameFor(workspace.id)

    const credentials = await caller.sync.credentials({ workspace: workspace.slug })

    expect(credentials).toEqual({
      url: `libsql://${dbName}-fake-org.aws-test.turso.io`,
      authToken: expect.stringMatching(/^database-token-/),
      expiresAt: expect.any(String),
    })
    expect(secondsBetween(parseUtc(now()), credentials.expiresAt)).toBeGreaterThan(0)
    expect(secondsBetween(parseUtc(now()), credentials.expiresAt)).toBeLessThanOrEqual(3600)
    expect(cloud.calls.databaseTokens).toEqual([dbName])
  })

  it("mints credentials for a workspace admin", async () => {
    const { workspace } = await createOwnerWithWorkspace("sync-admin")
    const admin = await addMember(workspace.id, "sync-admin-member", "admin")
    const { registry, cloud } = cloudRegistry()
    const caller = await callerFor(admin.email, registry)

    const credentials = await caller.sync.credentials({ workspace: workspace.slug })

    expect(credentials.authToken).toMatch(/^database-token-/)
    expect(secondsBetween(parseUtc(now()), credentials.expiresAt)).toBeLessThanOrEqual(3600)
    expect(cloud.calls.databaseTokens).toEqual([tursoDbNameFor(workspace.id)])
  })

  it("refuses a plain member without minting a token", async () => {
    const { workspace } = await createOwnerWithWorkspace("sync-member")
    const member = await addMember(workspace.id, "sync-plain-member", "member")
    const { registry, cloud } = cloudRegistry()
    const caller = await callerFor(member.email, registry)

    await expect(
      caller.sync.credentials({ workspace: workspace.slug })
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only workspace admins can request sync credentials",
    })
    expect(cloud.calls.ensureDatabase).toEqual([])
    expect(cloud.calls.databaseTokens).toEqual([])
  })
})

import { existsSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { auth } from "@knight-os/auth"
import { getWorkspaceMembership } from "@knight-os/auth/data-access"
import { getAppDb } from "#db"
import { workspaceRegistry } from "#db/workspace-registry"
import { createTestUser, sessionHeaders } from "#db/test-users"
import { makeRepos } from "#data-access/make-repos"
import { WorkspaceSettingsRepository } from "#data-access/workspace-settings"
import { createLogger } from "#services"
import {
  createWorkspace,
  WorkspaceOwnerNotFoundError,
  WorkspaceSlugTakenError,
} from "#use-cases/workspaces"

const adminContext = async () => {
  const admin = await createTestUser(
    `admin-${crypto.randomUUID()}@example.test`,
    "admin"
  )
  return {
    user: admin,
    db: await getAppDb(),
    workspaceRegistry,
    headers: new Headers(),
    logger: createLogger({ enabled: false }),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("createWorkspace", () => {
  it("creates the workspace with the named user as its owner", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser("owner@example.test")

    const created = await createWorkspace(ctx, {
      name: "Knight Life",
      slug: "knight-life",
      ownerEmail: owner.email,
      general: { timezone: "Australia/Brisbane" },
    })

    const membership = await getWorkspaceMembership(owner.id, "knight-life")
    expect(membership?.role).toBe("owner")
    expect(membership?.workspace.id).toBe(created.id)

    const adminMembership = await getWorkspaceMembership(
      ctx.user.id,
      "knight-life"
    )
    expect(adminMembership).toBeNull()

    const settings = await makeRepos(ctx.db, ctx).workspaceSettings.byWorkspaceId(
      created.id
    )
    expect(settings?.general.timezone).toBe("Australia/Brisbane")
    expect(existsSync(workspaceRegistry.pathFor(created.id))).toBe(true)
  })

  it("rejects an owner email that has no account", async () => {
    const ctx = await adminContext()

    await expect(
      createWorkspace(ctx, {
        name: "Ghost",
        slug: "ghost",
        ownerEmail: "nobody@example.test",
      })
    ).rejects.toBeInstanceOf(WorkspaceOwnerNotFoundError)
  })

  it("rejects an address that is already taken", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser("second-owner@example.test")
    const input = {
      name: "Taken",
      slug: "taken",
      ownerEmail: owner.email,
    }

    await createWorkspace(ctx, input)

    await expect(createWorkspace(ctx, input)).rejects.toBeInstanceOf(
      WorkspaceSlugTakenError
    )
  })
})

describe("createWorkspace partial failures", () => {
  it("still creates the workspace when eager database provisioning fails", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser(`deferred-${crypto.randomUUID()}@example.test`)
    const slug = `deferred-${crypto.randomUUID().slice(0, 8)}`
    const failingRegistry = {
      ensure: async () => {
        throw new Error("Turso Platform API is unavailable")
      },
    }

    const created = await createWorkspace(
      { ...ctx, workspaceRegistry: failingRegistry },
      { name: "Deferred", slug, ownerEmail: owner.email }
    )

    expect(created.slug).toBe(slug)
    const membership = await getWorkspaceMembership(owner.id, slug)
    expect(membership?.workspace.id).toBe(created.id)
    await expect(
      createWorkspace(ctx, { name: "Again", slug, ownerEmail: owner.email })
    ).rejects.toBeInstanceOf(WorkspaceSlugTakenError)
  })

  it("frees the address when saving the workspace settings fails", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser(`unsaved-${crypto.randomUUID()}@example.test`)
    const slug = `unsaved-${crypto.randomUUID().slice(0, 8)}`
    vi.spyOn(WorkspaceSettingsRepository.prototype, "saveGeneral").mockRejectedValueOnce(
      new Error("disk full")
    )

    await expect(
      createWorkspace(ctx, { name: "Unsaved", slug, ownerEmail: owner.email })
    ).rejects.toThrow("disk full")
    expect(await getWorkspaceMembership(owner.id, slug)).toBeNull()

    const created = await createWorkspace(ctx, {
      name: "Saved",
      slug,
      ownerEmail: owner.email,
    })
    expect((await getWorkspaceMembership(owner.id, slug))?.workspace.id).toBe(created.id)
  })
})

describe("better-auth workspace rules", () => {
  it("does not let a signed-in user create a workspace", async () => {
    await createTestUser("self-serve@example.test")
    const headers = await sessionHeaders("self-serve@example.test")

    await expect(
      auth.api.createOrganization({
        body: { name: "Mine", slug: "mine" },
        headers,
      })
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it("does not let an owner invite people", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser("inviter@example.test")
    const created = await createWorkspace(ctx, {
      name: "No Invites",
      slug: "no-invites",
      ownerEmail: owner.email,
    })
    const headers = await sessionHeaders(owner.email)

    await expect(
      auth.api.createInvitation({
        body: {
          email: "friend@example.test",
          role: "member",
          organizationId: created.id,
        },
        headers,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: "Invitations are not available",
    })
  })

  it("does not let an owner delete their workspace", async () => {
    const ctx = await adminContext()
    const owner = await createTestUser("deleter@example.test")
    const created = await createWorkspace(ctx, {
      name: "Kept",
      slug: "kept",
      ownerEmail: owner.email,
    })
    const headers = await sessionHeaders(owner.email)

    await expect(
      auth.api.deleteOrganization({
        body: { organizationId: created.id },
        headers,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: "Workspace deletion is not available",
    })
    expect((await getWorkspaceMembership(owner.id, "kept"))?.workspace.id).toBe(created.id)
  })
})

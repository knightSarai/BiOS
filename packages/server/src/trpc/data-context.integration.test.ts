import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { auth } from "@knight-os/auth"
import { createWorkspaceForOwner } from "@knight-os/auth/services"
import { now, parseUtc } from "@knight-os/core/datetime"
import { createDataCaller } from "@knight-os/data/router"
import { CURRENT_SCHEMA_VERSION, deletionKey, deletions, schemaVersion } from "@knight-os/data/schema"
import { createTestUser, sessionHeaders } from "#db/test-users"
import { createFakeTursoCloud } from "#db/test-turso-cloud"
import { createWorkspaceRegistry, type WorkspaceRegistry } from "#db/workspace-registry"
import { createDataContext, releaseAfterResponse, RequestReleasedError } from "./data-context"

const registries: WorkspaceRegistry[] = []

const newRegistry = () => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  registries.push(registry)
  return registry
}

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.closeAll()))
})

const unique = () => crypto.randomUUID().slice(0, 8)

const createUserWithWorkspace = async (label: string) => {
  const suffix = unique()
  const user = await createTestUser(`${label}-${suffix}@example.test`)
  const workspace = await createWorkspaceForOwner({
    name: `${label} ${suffix}`,
    slug: `${label}-${suffix}`,
    ownerId: user.id,
  })
  return { user, workspace: { id: workspace.id, slug: workspace.slug } }
}

const callerFor = async (email: string, registry: WorkspaceRegistry) => {
  const session = await auth.api.getSession({ headers: await sessionHeaders(email) })
  if (!session) throw new Error(`No session for ${email}`)
  return createDataCaller(
    createDataContext({ user: session.user, session: session.session, registry })
  )
}

const databaseFiles = (registry: WorkspaceRegistry) =>
  existsSync(registry.dataDir) ? readdirSync(registry.dataDir) : []

describe("data context workspace resolution", () => {
  it("rejects a signed-out caller without creating any database", async () => {
    const registry = newRegistry()
    const { workspace } = await createUserWithWorkspace("signed-out")
    const caller = createDataCaller(
      createDataContext({ user: null, session: null, registry })
    )

    await expect(caller.ping({ workspace: workspace.slug })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
    expect(databaseFiles(registry)).toEqual([])
  })

  it("rejects a signed-in non-member without creating any database", async () => {
    const registry = newRegistry()
    const { workspace } = await createUserWithWorkspace("owned")
    const outsider = await createTestUser(`outsider-${unique()}@example.test`)
    const caller = await callerFor(outsider.email, registry)

    await expect(caller.ping({ workspace: workspace.slug })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Workspace not found",
    })
    await expect(caller.ping({ workspace: "no-such-workspace" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    expect(databaseFiles(registry)).toEqual([])
  })

  it("opens only the member's own workspace database", async () => {
    const registry = newRegistry()
    const a = await createUserWithWorkspace("alpha")
    const b = await createUserWithWorkspace("beta")
    const caller = await callerFor(a.user.email, registry)

    await expect(caller.ping({ workspace: a.workspace.slug })).resolves.toEqual({
      ok: true,
      workspaceId: a.workspace.id,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    })
    await expect(caller.ping({ workspace: b.workspace.slug })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })

    const files = databaseFiles(registry)
    expect(files).toContain(`ws-${a.workspace.id}.db`)
    expect(files.some((file) => file.includes(b.workspace.id))).toBe(false)
  })

  it("keeps each workspace in its own SQLite file with isolated rows", async () => {
    const registry = newRegistry()
    const a = await createUserWithWorkspace("isolated-a")
    const b = await createUserWithWorkspace("isolated-b")

    const dbA = await registry.ensure(a.workspace.id)
    const dbB = await registry.ensure(b.workspace.id)

    await dbA.withTransaction(async (tx) => {
      await tx.insert(deletions).values({
        ownerKey: deletionKey("area", "only-in-a"),
        workspaceId: a.workspace.id,
        deletedAt: parseUtc(now()),
      })
    })

    expect(registry.pathFor(a.workspace.id)).not.toBe(registry.pathFor(b.workspace.id))
    expect(existsSync(registry.pathFor(a.workspace.id))).toBe(true)
    expect(existsSync(registry.pathFor(b.workspace.id))).toBe(true)
    expect(await dbA.db.select({ key: deletions.ownerKey }).from(deletions)).toEqual([
      { key: "area:only-in-a" },
    ])
    expect(await dbB.db.select().from(deletions)).toEqual([])
  })

  it("coalesces concurrent ensure calls for the same workspace", async () => {
    const registry = newRegistry()
    const { workspace } = await createUserWithWorkspace("concurrent")

    const handles = await Promise.all(
      Array.from({ length: 10 }, () => registry.ensure(workspace.id))
    )

    for (const handle of handles) expect(handle).toBe(handles[0])
    expect(await registry.ensure(workspace.id)).toBe(handles[0])
    expect(await handles[0]!.db.select().from(schemaVersion)).toEqual([
      { version: CURRENT_SCHEMA_VERSION, updatedAt: expect.any(String) },
    ])
    expect(
      databaseFiles(registry).filter((file) => file.endsWith(".db"))
    ).toEqual([`ws-${workspace.id}.db`])
  })

  it("reopens a closed workspace database with its data intact", async () => {
    const registry = newRegistry()
    const { workspace } = await createUserWithWorkspace("reopen")
    const first = await registry.ensure(workspace.id)
    await first.db.insert(deletions).values({
      ownerKey: deletionKey("goal", "g1"),
      workspaceId: workspace.id,
      deletedAt: parseUtc(now()),
    })

    await registry.close(workspace.id)
    const second = await registry.ensure(workspace.id)

    expect(second).not.toBe(first)
    expect(await second.db.select({ key: deletions.ownerKey }).from(deletions)).toEqual([
      { key: "goal:g1" },
    ])
  })

  it("refuses workspace ids that are not safe file names", () => {
    const registry = newRegistry()

    expect(() => registry.pathFor("../escape")).toThrow("Invalid workspace id")
    expect(databaseFiles(registry)).toEqual([])
  })
})

describe("request workspace leases", () => {
  it("keeps the handle a request resolved open across a refresh until the request releases it", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const registry = createWorkspaceRegistry({
      turso: { platform: cloud.platform, connect: cloud.connect },
    })
    registries.push(registry)
    const { user, workspace } = await createUserWithWorkspace("leased")
    const session = await auth.api.getSession({ headers: await sessionHeaders(user.email) })
    if (!session) throw new Error("No session")
    const context = createDataContext({ user: session.user, session: session.session, registry })

    const resolved = await context.resolveWorkspace(workspace.slug)
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    await registry.ensure(workspace.id)

    expect(cloud.calls.closes).toEqual([])
    expect(await resolved.db.select().from(schemaVersion)).toHaveLength(1)

    context.release()

    expect(cloud.calls.closes).toEqual(["group-token-1"])
  })

  it("releases a lease that arrives after the request was cancelled", async () => {
    const { user, workspace } = await createUserWithWorkspace("late-lease")
    const session = await auth.api.getSession({ headers: await sessionHeaders(user.email) })
    if (!session) throw new Error("No session")
    const registry = newRegistry()
    const database = await registry.ensure(workspace.id)
    const leaseRelease = vi.fn()
    let grant: () => void = () => undefined
    const acquired = new Promise<void>((resolve) => {
      grant = resolve
    })
    const acquire = vi.fn(async () => {
      await acquired
      return { database, release: leaseRelease }
    })
    const context = createDataContext({
      user: session.user,
      session: session.session,
      registry: { acquire },
    })

    const resolving = context.resolveWorkspace(workspace.slug)
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1))
    const response = releaseAfterResponse(new Response("never read"), context.release)
    await response.body?.cancel()
    expect(leaseRelease).not.toHaveBeenCalled()

    grant()
    await expect(resolving).rejects.toBeInstanceOf(RequestReleasedError)
    expect(leaseRelease).toHaveBeenCalledTimes(1)
    context.release()
    expect(leaseRelease).toHaveBeenCalledTimes(1)
  })

  it("lets a refresh close the old handle when a cancelled request's lease arrives late", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const registry = createWorkspaceRegistry({
      turso: { platform: cloud.platform, connect: cloud.connect },
    })
    registries.push(registry)
    const { user, workspace } = await createUserWithWorkspace("late-refresh")
    const session = await auth.api.getSession({ headers: await sessionHeaders(user.email) })
    if (!session) throw new Error("No session")
    await registry.ensure(workspace.id)
    const context = createDataContext({ user: session.user, session: session.session, registry })

    const resolving = context.resolveWorkspace(workspace.slug)
    context.release()
    await expect(resolving).rejects.toBeInstanceOf(RequestReleasedError)

    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    await registry.ensure(workspace.id)
    await vi.waitFor(() => expect(cloud.calls.closes).toEqual(["group-token-1"]))
  })

  it("releases once the streamed body has been read to the end", async () => {
    const release = vi.fn()
    const response = releaseAfterResponse(
      new Response("streamed", { status: 200, headers: { "x-test": "kept" } }),
      release
    )

    expect(release).not.toHaveBeenCalled()
    expect(response.headers.get("x-test")).toBe("kept")
    expect(await response.text()).toBe("streamed")
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("releases when the client cancels the body", async () => {
    const release = vi.fn()
    const response = releaseAfterResponse(new Response("never read"), release)

    await response.body?.cancel()

    expect(release).toHaveBeenCalledTimes(1)
  })

  it("releases at once for a response without a body", () => {
    const release = vi.fn()

    releaseAfterResponse(new Response(null, { status: 204 }), release)

    expect(release).toHaveBeenCalledTimes(1)
  })
})

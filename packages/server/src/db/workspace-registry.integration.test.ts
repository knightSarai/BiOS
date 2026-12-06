import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { now, parseUtc, secondsBetween } from "@knight-os/core/datetime"
import { CURRENT_SCHEMA_VERSION, schemaVersion } from "@knight-os/data/schema"
import {
  createDocument,
  createUseCaseContext,
  makeRepos,
  renameOwnerContent,
  type ContentOwner,
} from "@knight-os/data"
import { createFakeTursoCloud } from "./test-turso-cloud"
import { tursoDbNameFor } from "./turso-platform"
import {
  createWorkspaceRegistry,
  SyncNotConfiguredError,
  type WorkspaceRegistry,
} from "./workspace-registry"

const registries: WorkspaceRegistry[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(registries.splice(0).map((registry) => registry.closeAll()))
})

const newRegistry = () => {
  const registry = createWorkspaceRegistry({
    dataDir: join(mkdtempSync(join(tmpdir(), "knight-os-ws-")), "workspaces"),
  })
  registries.push(registry)
  return registry
}

const owner: ContentOwner = { kind: "document", id: "doc-1" }
const eager = { minRowCount: 1, idleMs: 0 }

const seedEditedDocument = async (registry: WorkspaceRegistry, workspaceId: string) => {
  const database = await registry.ensure(workspaceId)
  const ctx = createUseCaseContext({ workspaceId, ...database })
  await createDocument(ctx, { id: owner.id, title: "Notes" })
  await renameOwnerContent(ctx.repos, owner, "Renamed notes")
  return makeRepos(database.db, workspaceId)
}

describe("compactOpenWorkspaces", () => {
  it("compacts every open workspace and leaves closed ones alone", async () => {
    const registry = newRegistry()
    const reposA = await seedEditedDocument(registry, "ws-a")
    const reposB = await seedEditedDocument(registry, "ws-b")
    const closedIds = await reposB.contentUpdates.listIds(owner)
    expect(closedIds).toHaveLength(2)
    await registry.close("ws-b")

    const results = await registry.compactOpenWorkspaces(eager)

    expect(results).toEqual([
      expect.objectContaining({ workspaceId: "ws-a", checked: 1, compacted: 1 }),
    ])
    expect(await reposA.contentUpdates.listIds(owner)).toHaveLength(1)
    const reopened = await registry.ensure("ws-b")
    expect(await makeRepos(reopened.db, "ws-b").contentUpdates.listIds(owner)).toEqual(closedIds)
  })

  it("does nothing while the content is still within the default idle window", async () => {
    const registry = newRegistry()
    const repos = await seedEditedDocument(registry, "ws-a")

    expect(await registry.compactOpenWorkspaces({ minRowCount: 1 })).toEqual([
      expect.objectContaining({ workspaceId: "ws-a", checked: 0, compacted: 0 }),
    ])
    expect(await repos.contentUpdates.listIds(owner)).toHaveLength(2)
  })
})

const newCloudRegistry = (
  cloud = createFakeTursoCloud(),
  options: { group?: string; useTursoDb?: boolean; dbPrefix?: string } = {}
) => {
  const registry = createWorkspaceRegistry({
    turso: { platform: cloud.platform, connect: cloud.connect, ...options },
  })
  registries.push(registry)
  return { registry, cloud }
}

const workspaceId = "Ab3dEfGhIjKlMnOpQrStUvWxYz012345"
const otherWorkspaceId = "Zz9yXwVuTsRqPoNmLkJiHgFeDcBa6789"

describe("registry mode", () => {
  it("uses local files when no Cloud credentials are set", () => {
    const registry = createWorkspaceRegistry()
    registries.push(registry)

    expect(registry.mode).toBe("local")
  })

  it("uses Turso Cloud when credentials are set and no data dir is passed", () => {
    vi.stubEnv("TURSO_ORGANIZATION", "fake-org")
    vi.stubEnv("TURSO_API_TOKEN", "fake-api-token")
    const registry = createWorkspaceRegistry()
    registries.push(registry)

    expect(registry.mode).toBe("turso")
  })

  it("stays on local files when a data dir is passed even with Cloud credentials set", () => {
    vi.stubEnv("TURSO_ORGANIZATION", "fake-org")
    vi.stubEnv("TURSO_API_TOKEN", "fake-api-token")

    expect(newRegistry().mode).toBe("local")
  })

  it("refuses a Turso config with only one of the organization and API token", () => {
    vi.stubEnv("TURSO_ORGANIZATION", "fake-org")
    vi.stubEnv("TURSO_API_TOKEN", "")

    expect(() => createWorkspaceRegistry()).toThrow(
      "Incomplete Turso configuration: both TURSO_ORGANIZATION and TURSO_API_TOKEN must be set"
    )

    vi.stubEnv("TURSO_ORGANIZATION", "")
    vi.stubEnv("TURSO_API_TOKEN", "fake-api-token")

    expect(() => createWorkspaceRegistry()).toThrow("Incomplete Turso configuration")
  })

  it("refuses local files in production", () => {
    vi.stubEnv("NODE_ENV", "production")

    expect(() => createWorkspaceRegistry()).toThrow(
      "production needs TURSO_ORGANIZATION and TURSO_API_TOKEN"
    )
  })

  it("refuses sync credentials in local mode", async () => {
    const registry = newRegistry()

    await expect(registry.mintSyncCredentials("ws-a")).rejects.toBeInstanceOf(
      SyncNotConfiguredError
    )
    await expect(registry.mintSyncCredentials("ws-a")).rejects.toThrow(
      "Cloud sync is not configured on this server"
    )
  })
})

describe("Turso Cloud mode", () => {
  it("provisions, connects and migrates the workspace database", async () => {
    const { registry, cloud } = newCloudRegistry(createFakeTursoCloud(), {
      group: "workspaces",
    })
    const dbName = tursoDbNameFor(workspaceId)

    const database = await registry.ensure(workspaceId)

    expect(registry.mode).toBe("turso")
    expect(cloud.calls.ensureDatabase).toEqual([
      { name: dbName, group: "workspaces", useTursoDb: false },
    ])
    expect(cloud.calls.groupTokens).toEqual(["workspaces"])
    expect(cloud.calls.connects).toEqual([
      {
        url: `https://${dbName}-fake-org.aws-test.turso.io`,
        authToken: "group-token-1",
      },
    ])
    expect(await database.db.select().from(schemaVersion)).toEqual([
      { version: CURRENT_SCHEMA_VERSION, updatedAt: expect.any(String) },
    ])
  })

  it("passes the tursodb opt-in through to provisioning", async () => {
    const { registry, cloud } = newCloudRegistry(createFakeTursoCloud(), {
      useTursoDb: true,
    })

    await registry.ensure(workspaceId)

    expect(cloud.calls.ensureDatabase).toEqual([
      { name: tursoDbNameFor(workspaceId), group: "default", useTursoDb: true },
    ])
  })

  it("coalesces concurrent opens and shares one group token across workspaces", async () => {
    const { registry, cloud } = newCloudRegistry()

    const handles = await Promise.all([
      ...Array.from({ length: 5 }, () => registry.ensure(workspaceId)),
      registry.ensure(otherWorkspaceId),
    ])

    for (const handle of handles.slice(0, 5)) expect(handle).toBe(handles[0])
    expect(await registry.ensure(workspaceId)).toBe(handles[0])
    expect(cloud.calls.groupTokens).toHaveLength(1)
    expect(cloud.calls.connects.map((call) => call.authToken)).toEqual([
      "group-token-1",
      "group-token-1",
    ])
  })

  it("refreshes an expiring group token and reopens the handle that used it", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const { registry } = newCloudRegistry(cloud)

    const first = await registry.ensure(workspaceId)
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    const second = await registry.ensure(workspaceId)
    const third = await registry.ensure(workspaceId)

    expect(second).not.toBe(first)
    expect(third).toBe(second)
    expect(cloud.calls.groupTokens).toHaveLength(2)
    expect(cloud.calls.connects.map((call) => call.authToken)).toEqual([
      "group-token-1",
      "group-token-2",
    ])
    expect(cloud.calls.closes).toEqual(["group-token-1"])
    expect(await second.db.select().from(schemaVersion)).toHaveLength(1)
  })

  it("keeps serving a still-valid handle when the refresh fails", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const { registry } = newCloudRegistry(cloud)

    const first = await registry.ensure(workspaceId)
    cloud.settings.unavailable = true

    expect(await registry.ensure(workspaceId)).toBe(first)
    expect(cloud.calls.closes).toEqual([])
    expect(await first.db.select().from(schemaVersion)).toHaveLength(1)

    cloud.settings.unavailable = false
    expect(await registry.ensure(workspaceId)).not.toBe(first)
    expect(cloud.calls.closes).toEqual(["group-token-1"])
  })

  it("fails the request when the refresh fails and the cached token has expired", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = -60
    const { registry } = newCloudRegistry(cloud)

    await registry.ensure(workspaceId)
    cloud.settings.unavailable = true

    await expect(registry.ensure(workspaceId)).rejects.toThrow(
      "Turso Platform API is unavailable"
    )
  })

  it("keeps a leased handle open across a refresh until the lease is released", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const { registry } = newCloudRegistry(cloud)

    const lease = await registry.acquire(workspaceId)
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    const refreshed = await registry.ensure(workspaceId)

    expect(refreshed).not.toBe(lease.database)
    expect(cloud.calls.closes).toEqual([])
    expect(await lease.database.db.select().from(schemaVersion)).toHaveLength(1)

    lease.release()
    lease.release()

    expect(cloud.calls.closes).toEqual(["group-token-1"])
    expect(await refreshed.db.select().from(schemaVersion)).toHaveLength(1)
  })

  it("closes a retired handle that is still leased when the registry closes", async () => {
    const cloud = createFakeTursoCloud()
    cloud.settings.groupTokenTtlSeconds = 30 * 60
    const { registry } = newCloudRegistry(cloud)

    await registry.acquire(workspaceId)
    cloud.settings.groupTokenTtlSeconds = 7 * 86_400
    await registry.ensure(workspaceId)
    await registry.closeAll()

    expect(cloud.calls.closes).toEqual(["group-token-2", "group-token-1"])
  })

  it("mints database-scoped sync credentials for a provisioned workspace", async () => {
    const { registry, cloud } = newCloudRegistry()
    const dbName = tursoDbNameFor(workspaceId)

    const credentials = await registry.mintSyncCredentials(workspaceId)

    expect(credentials).toEqual({
      url: `libsql://${dbName}-fake-org.aws-test.turso.io`,
      authToken: "database-token-2",
      expiresAt: expect.any(String),
    })
    expect(secondsBetween(parseUtc(now()), credentials.expiresAt)).toBeGreaterThan(0)
    expect(secondsBetween(parseUtc(now()), credentials.expiresAt)).toBeLessThanOrEqual(3600)
    expect(cloud.calls.ensureDatabase.map((call) => call.name)).toEqual([dbName])
    expect(cloud.calls.connects).toHaveLength(1)
    expect(cloud.calls.databaseTokens).toEqual([dbName])
  })

  it("names databases and sync tokens with the dbPrefix option", async () => {
    const { registry, cloud } = newCloudRegistry(createFakeTursoCloud(), {
      dbPrefix: "dev",
    })
    const dbName = tursoDbNameFor(workspaceId, "dev-")

    await registry.mintSyncCredentials(workspaceId)

    expect(dbName.startsWith("dev-ws-")).toBe(true)
    expect(cloud.calls.ensureDatabase.map((call) => call.name)).toEqual([dbName])
    expect(cloud.calls.databaseTokens).toEqual([dbName])
  })

  it("reads the database prefix from TURSO_DB_PREFIX", async () => {
    vi.stubEnv("TURSO_DB_PREFIX", "dev-")
    const { registry, cloud } = newCloudRegistry()
    const dbName = tursoDbNameFor(workspaceId, "dev-")

    await registry.mintSyncCredentials(workspaceId)

    expect(cloud.calls.ensureDatabase.map((call) => call.name)).toEqual([dbName])
    expect(cloud.calls.databaseTokens).toEqual([dbName])
  })

  it("prefers the dbPrefix option over TURSO_DB_PREFIX", async () => {
    vi.stubEnv("TURSO_DB_PREFIX", "dev-")
    const { registry, cloud } = newCloudRegistry(createFakeTursoCloud(), {
      dbPrefix: "",
    })

    await registry.ensure(workspaceId)

    expect(cloud.calls.ensureDatabase.map((call) => call.name)).toEqual([
      tursoDbNameFor(workspaceId),
    ])
  })

  it("refuses an invalid TURSO_DB_PREFIX in Turso mode", () => {
    vi.stubEnv("TURSO_DB_PREFIX", "Dev_")

    expect(() => newCloudRegistry()).toThrow("Invalid Turso database prefix: Dev_")
  })

  it("ignores TURSO_DB_PREFIX in local mode", () => {
    vi.stubEnv("TURSO_DB_PREFIX", "Dev_")

    expect(newRegistry().mode).toBe("local")
  })
})

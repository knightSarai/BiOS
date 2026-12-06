import { afterEach, describe, expect, it } from "vitest"
import { TRPCError } from "@trpc/server"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import {
  BadRequestError,
  ConflictError,
  DomainError,
  ForbiddenError,
  GENERIC_ERROR_MESSAGE,
  NotFoundError,
  UnauthorizedError,
} from "@knight-os/core/errors"
import { CURRENT_SCHEMA_VERSION } from "../schema/helpers"
import { openMigratedDb } from "../test/local-db"
import type { DataContext } from "./context"
import { createDataCaller, dataRouter } from "./index"
import { baseProcedure, createCallerFactory, createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

class WorkspaceGoneError extends NotFoundError {
  constructor() {
    super("Workspace not found")
  }
}

const throwing = (error: unknown) => () => {
  throw error
}

const errorRouter = createDataRouter({
  badRequest: baseProcedure.query(throwing(new BadRequestError("Invalid cursor"))),
  unauthorized: baseProcedure.query(throwing(new UnauthorizedError("Session expired"))),
  forbidden: baseProcedure.query(throwing(new ForbiddenError("Not yours"))),
  notFound: baseProcedure.query(throwing(new NotFoundError("Area not found"))),
  notFoundSubclass: baseProcedure.query(throwing(new WorkspaceGoneError())),
  conflict: baseProcedure.query(throwing(new ConflictError("Already merged"))),
  unmappedDomain: baseProcedure.query(throwing(new DomainError("ledger broke"))),
  unknown: baseProcedure.query(throwing(new Error("SQLITE_BUSY: database is locked"))),
  internalTrpc: baseProcedure.query(
    throwing(new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "UNIQUE constraint failed" }))
  ),
  intentionalTrpc: baseProcedure.query(
    throwing(new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Slow down" }))
  ),
  resolved: workspaceProcedure.query(({ ctx }) => ctx.workspace),
})

const noWorkspaces: DataContext = {
  resolveWorkspace: async () => {
    throw new WorkspaceGoneError()
  },
}

const errorCaller = createCallerFactory(errorRouter)(noWorkspaces)

describe("data router error translator", () => {
  it.each([
    ["badRequest", "BAD_REQUEST", "Invalid cursor"],
    ["unauthorized", "UNAUTHORIZED", "Session expired"],
    ["forbidden", "FORBIDDEN", "Not yours"],
    ["notFound", "NOT_FOUND", "Area not found"],
    ["notFoundSubclass", "NOT_FOUND", "Workspace not found"],
    ["conflict", "CONFLICT", "Already merged"],
  ] as const)("maps %s to %s with the domain message", async (procedure, code, message) => {
    await expect(errorCaller[procedure]()).rejects.toMatchObject({ code, message })
  })

  it("masks domain errors whose status has no transport code", async () => {
    await expect(errorCaller.unmappedDomain()).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: GENERIC_ERROR_MESSAGE,
      cause: { message: "ledger broke" },
    })
  })

  it("masks unexpected errors and keeps the original as cause", async () => {
    await expect(errorCaller.unknown()).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: GENERIC_ERROR_MESSAGE,
      cause: { message: "SQLITE_BUSY: database is locked" },
    })
  })

  it("masks the message of INTERNAL_SERVER_ERROR TRPCErrors", async () => {
    await expect(errorCaller.internalTrpc()).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: GENERIC_ERROR_MESSAGE,
    })
  })

  it("passes deliberately thrown non-5xx TRPCErrors through", async () => {
    await expect(errorCaller.intentionalTrpc()).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "Slow down",
    })
  })

  it("translates errors thrown while resolving the workspace", async () => {
    await expect(errorCaller.resolved({ workspace: "gone" })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Workspace not found",
    })
  })

  it("rejects a blank workspace before resolving it", async () => {
    await expect(errorCaller.resolved({ workspace: "   " })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
  })
})

describe("data router wire responses", () => {
  const handle = (path: string) =>
    fetchRequestHandler({
      endpoint: "/api/data",
      req: new Request(`http://test.local/api/data/${path}`),
      router: errorRouter,
      createContext: () => noWorkspaces,
    })

  it("returns the HTTP status of the domain error", async () => {
    const res = await handle("conflict")

    expect(res.status).toBe(409)
    expect(await res.text()).toContain("Already merged")
  })

  it("never leaks a stack or internal message", async () => {
    const res = await handle("unknown")
    const body = await res.text()

    expect(res.status).toBe(500)
    expect(body).not.toContain("stack")
    expect(body).not.toContain("SQLITE_BUSY")
    expect(body).toContain(GENERIC_ERROR_MESSAGE)
  })
})

describe("ping", () => {
  const handles: Array<{ close: () => Promise<void> | void }> = []

  afterEach(async () => {
    await Promise.all(handles.splice(0).map((handle) => handle.close()))
  })

  it("reads the schema version from the resolved workspace database", async () => {
    const handle = await openMigratedDb()
    handles.push(handle)
    const requested: string[] = []

    const caller = createDataCaller({
      resolveWorkspace: async (slug) => {
        requested.push(slug)
        return {
          id: "ws-1",
          slug,
          db: handle.db,
          withTransaction: handle.withTransaction,
        }
      },
    })

    await expect(caller.ping({ workspace: " knight-life " })).resolves.toEqual({
      ok: true,
      workspaceId: "ws-1",
      schemaVersion: CURRENT_SCHEMA_VERSION,
    })
    expect(requested).toEqual(["knight-life"])
  })

  it("serves ping over the fetch adapter as plain JSON", async () => {
    const handle = await openMigratedDb()
    handles.push(handle)
    const input = encodeURIComponent(JSON.stringify({ workspace: "knight-life" }))

    const res = await fetchRequestHandler({
      endpoint: "/api/data",
      req: new Request(`http://test.local/api/data/ping?input=${input}`),
      router: dataRouter,
      createContext: () => ({
        resolveWorkspace: async (slug) => ({
          id: "ws-1",
          slug,
          db: handle.db,
          withTransaction: handle.withTransaction,
        }),
      }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      result: {
        data: { ok: true, workspaceId: "ws-1", schemaVersion: CURRENT_SCHEMA_VERSION },
      },
    })
  })
})

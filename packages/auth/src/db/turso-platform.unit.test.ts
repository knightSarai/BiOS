import { describe, expect, it, vi } from "vitest"
import {
  createTursoPlatformClient,
  normalizeTursoDbPrefix,
  resolveTursoEnvConfig,
  tursoAppDbNameFor,
  tursoDbNameFor,
  TursoPlatformError,
} from "./turso-platform"

const TURSO_DB_NAME = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/

type Reply = { status: number; body?: unknown }

const json = ({ status, body }: Reply) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const fakeFetch = (...replies: Reply[]) => {
  const queue = [...replies]
  return vi.fn(async (..._args: Parameters<typeof fetch>) => {
    const reply = queue.shift()
    if (!reply) throw new Error("Unexpected request")
    return json(reply)
  })
}

const clientWith = (fetchImpl: ReturnType<typeof fakeFetch>) =>
  createTursoPlatformClient({
    organization: "acme",
    apiToken: "platform-token",
    fetchImpl: fetchImpl as unknown as typeof fetch,
  })

const requestAt = (fetchImpl: ReturnType<typeof fakeFetch>, index: number) => {
  const [url, init] = fetchImpl.mock.calls[index]!
  return { url: String(url), init: init! }
}

const jwtWith = (claims: object) =>
  [
    Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "signature",
  ].join(".")

const databaseBody = {
  database: {
    DbId: "0d1c2b3a",
    Name: "ws-alpha",
    Hostname: "ws-alpha-acme.aws-us-east-1.turso.io",
    group: "default",
  },
}

const alpha = {
  id: "0d1c2b3a",
  name: "ws-alpha",
  hostname: "ws-alpha-acme.aws-us-east-1.turso.io",
  group: "default",
}

describe("tursoDbNameFor", () => {
  it("keeps a lowercase id readable", () => {
    expect(tursoDbNameFor("alpha-123")).toBe("ws-alpha-123")
  })

  it("hashes a mixed-case Better Auth id into a valid name", () => {
    const name = tursoDbNameFor("Ab3dEfGhIjKlMnOpQrStUvWxYz012345")

    expect(name).toMatch(/^ws-ab3defghijklmnopqrstuvwxyz012345-[0-9a-f]{8}$/)
    expect(name).toMatch(TURSO_DB_NAME)
  })

  it("replaces underscores and collapses hyphens", () => {
    const name = tursoDbNameFor("__my__Workspace--id_")

    expect(name).toMatch(/^ws-my-workspace-id-[0-9a-f]{8}$/)
    expect(name).toMatch(TURSO_DB_NAME)
  })

  it("never ends a plain id's name with a hyphen", () => {
    expect(tursoDbNameFor("trailing-")).toMatch(/^ws-trailing-[0-9a-f]{8}$/)
  })

  it("falls back to the hash alone when nothing alphanumeric is left", () => {
    expect(tursoDbNameFor("___")).toMatch(/^ws-[0-9a-f]{8}$/)
  })

  it("keeps ids longer than 60 characters within 64", () => {
    const plain = "a".repeat(61)
    const mixed = "B".repeat(100)

    for (const id of [plain, mixed, "a".repeat(60)]) {
      const name = tursoDbNameFor(id)
      expect(name.length).toBeLessThanOrEqual(64)
      expect(name).toMatch(TURSO_DB_NAME)
    }
    expect(tursoDbNameFor("a".repeat(60))).toBe(`ws-${"a".repeat(60)}`)
    expect(tursoDbNameFor(plain)).not.toBe(`ws-${plain}`)
  })

  it("rejects ids with characters outside the workspace id alphabet", () => {
    for (const id of ["../escape", "has space", "dot.ted", ""]) {
      expect(() => tursoDbNameFor(id)).toThrow("Invalid workspace id")
    }
  })

  it("is deterministic and separates ids that differ only in case", () => {
    const id = "Ab3dEfGhIjKlMnOpQrStUvWxYz012345"

    expect(tursoDbNameFor(id)).toBe(tursoDbNameFor(id))
    expect(tursoDbNameFor(id)).not.toBe(tursoDbNameFor(id.toLowerCase()))
    expect(tursoDbNameFor("ABC")).not.toBe(tursoDbNameFor("AbC"))
    expect(tursoDbNameFor("a_b")).not.toBe(tursoDbNameFor("a-b"))
  })

  it("prepends a database prefix", () => {
    expect(tursoDbNameFor("alpha-123", "dev-")).toBe("dev-ws-alpha-123")
  })

  it("adds the trailing hyphen a prefix leaves out", () => {
    expect(tursoDbNameFor("alpha-123", "dev")).toBe("dev-ws-alpha-123")
  })

  it("keeps the unprefixed name for an empty or missing prefix", () => {
    expect(tursoDbNameFor("alpha-123", "")).toBe("ws-alpha-123")
    expect(tursoDbNameFor("alpha-123", undefined)).toBe("ws-alpha-123")
  })

  it("prefixes hashed names for mixed-case ids", () => {
    const id = "Ab3dEfGhIjKlMnOpQrStUvWxYz012345"
    const name = tursoDbNameFor(id, "dev-")

    expect(name).toMatch(/^dev-ws-ab3defghijklmnopqrstuvwxyz012345-[0-9a-f]{8}$/)
    expect(name.slice("dev-".length)).toBe(tursoDbNameFor(id))
    expect(name).toMatch(TURSO_DB_NAME)
  })

  it("keeps prefixed names within 64 characters", () => {
    const longPrefix = `${"p".repeat(31)}-`

    for (const prefix of ["dev-", longPrefix]) {
      for (const id of ["a".repeat(56), "a".repeat(61), "B".repeat(100), "___"]) {
        const name = tursoDbNameFor(id, prefix)
        expect(name.length).toBeLessThanOrEqual(64)
        expect(name).toMatch(TURSO_DB_NAME)
        expect(name.startsWith(`${prefix}ws-`)).toBe(true)
      }
    }
    expect(tursoDbNameFor("a".repeat(56), "dev-")).toBe(`dev-ws-${"a".repeat(56)}`)
    expect(tursoDbNameFor("a".repeat(57), "dev-")).toMatch(/^dev-ws-a+-[0-9a-f]{8}$/)
  })

  it("rejects invalid prefixes", () => {
    for (const prefix of ["Dev", "dev_", "-dev", "dev.", "dev ws"]) {
      expect(() => tursoDbNameFor("alpha", prefix)).toThrow(
        `Invalid Turso database prefix: ${prefix}`
      )
    }
    expect(() => tursoDbNameFor("alpha", "p".repeat(32))).toThrow("longer than 32")
    expect(normalizeTursoDbPrefix("p".repeat(31))).toBe(`${"p".repeat(31)}-`)
  })
})

describe("tursoAppDbNameFor", () => {
  it("names the control-plane database app, after the prefix", () => {
    expect(tursoAppDbNameFor()).toBe("app")
    expect(tursoAppDbNameFor("")).toBe("app")
    expect(tursoAppDbNameFor("dev-")).toBe("dev-app")
    expect(tursoAppDbNameFor("dev")).toBe("dev-app")
    expect(tursoAppDbNameFor("dev-gate-1a2b3c4d-")).toBe("dev-gate-1a2b3c4d-app")
  })

  it("never collides with a workspace database name", () => {
    for (const prefix of ["", "dev-"]) {
      const appName = tursoAppDbNameFor(prefix)
      for (const id of ["app", "a", "pp", "APP", "_app"]) {
        expect(tursoDbNameFor(id, prefix)).not.toBe(appName)
      }
      expect(appName).toMatch(TURSO_DB_NAME)
    }
  })

  it("rejects an invalid prefix", () => {
    expect(() => tursoAppDbNameFor("Dev_")).toThrow(
      "Invalid Turso database prefix: Dev_"
    )
  })
})

describe("resolveTursoEnvConfig", () => {
  it("returns null when Turso is not configured", () => {
    expect(resolveTursoEnvConfig({})).toBeNull()
    expect(
      resolveTursoEnvConfig({ TURSO_ORGANIZATION: "", TURSO_API_TOKEN: "" })
    ).toBeNull()
  })

  it("refuses to run production without Turso", () => {
    const message =
      "Turso is not configured: production needs TURSO_ORGANIZATION and TURSO_API_TOKEN and never falls back to local SQLite files"
    expect(() => resolveTursoEnvConfig({ NODE_ENV: "production" })).toThrow(
      message
    )
    expect(() =>
      resolveTursoEnvConfig({
        NODE_ENV: "production",
        TURSO_ORGANIZATION: "",
        TURSO_API_TOKEN: "",
      })
    ).toThrow(message)
    expect(
      resolveTursoEnvConfig({
        NODE_ENV: "production",
        TURSO_ORGANIZATION: "acme",
        TURSO_API_TOKEN: "secret",
      })
    ).toMatchObject({ organization: "acme", apiToken: "secret" })
  })

  it("refuses half a configuration", () => {
    const message =
      "Incomplete Turso configuration: both TURSO_ORGANIZATION and TURSO_API_TOKEN must be set"
    expect(() => resolveTursoEnvConfig({ TURSO_ORGANIZATION: "acme" })).toThrow(
      message
    )
    expect(() => resolveTursoEnvConfig({ TURSO_API_TOKEN: "secret" })).toThrow(
      message
    )
  })

  it("applies defaults for the optional settings", () => {
    expect(
      resolveTursoEnvConfig({ TURSO_ORGANIZATION: "acme", TURSO_API_TOKEN: "secret" })
    ).toEqual({
      organization: "acme",
      apiToken: "secret",
      group: "default",
      useTursoDb: false,
      dbPrefix: "",
    })
  })

  it("reads the group, tursodb flag and normalized prefix", () => {
    expect(
      resolveTursoEnvConfig({
        TURSO_ORGANIZATION: "acme",
        TURSO_API_TOKEN: "secret",
        TURSO_GROUP: "eu",
        TURSO_USE_TURSODB: "true",
        TURSO_DB_PREFIX: "dev",
      })
    ).toEqual({
      organization: "acme",
      apiToken: "secret",
      group: "eu",
      useTursoDb: true,
      dbPrefix: "dev-",
    })
  })

  it("rejects an invalid TURSO_DB_PREFIX", () => {
    expect(() =>
      resolveTursoEnvConfig({
        TURSO_ORGANIZATION: "acme",
        TURSO_API_TOKEN: "secret",
        TURSO_DB_PREFIX: "Dev_",
      })
    ).toThrow("Invalid Turso database prefix: Dev_")
  })
})

describe("createTursoPlatformClient", () => {
  it("reads a database and sends the platform token", async () => {
    const fetchImpl = fakeFetch({ status: 200, body: databaseBody })

    await expect(clientWith(fetchImpl).getDatabase("ws-alpha")).resolves.toEqual(alpha)

    const { url, init } = requestAt(fetchImpl, 0)
    expect(url).toBe("https://api.turso.tech/v1/organizations/acme/databases/ws-alpha")
    expect(init.method).toBe("GET")
    expect(init.headers).toEqual({ Authorization: "Bearer platform-token" })
  })

  it("returns null for a database that does not exist", async () => {
    const fetchImpl = fakeFetch({ status: 404, body: { error: "record not found" } })

    await expect(clientWith(fetchImpl).getDatabase("ws-missing")).resolves.toBeNull()
  })

  it("raises a TursoPlatformError with the API message on other failures", async () => {
    const fetchImpl = fakeFetch({ status: 401, body: { error: "invalid token" } })

    const failure = clientWith(fetchImpl).getDatabase("ws-alpha")

    await expect(failure).rejects.toBeInstanceOf(TursoPlatformError)
    await expect(failure).rejects.toMatchObject({
      status: 401,
      message: "Turso Platform API failed to read database ws-alpha (HTTP 401): invalid token",
    })
  })

  it("creates a database in the group without the tursodb flag by default", async () => {
    const fetchImpl = fakeFetch({ status: 200, body: databaseBody })

    await expect(
      clientWith(fetchImpl).createDatabase("ws-alpha", { group: "default" })
    ).resolves.toEqual(alpha)

    const { url, init } = requestAt(fetchImpl, 0)
    expect(url).toBe("https://api.turso.tech/v1/organizations/acme/databases")
    expect(init.method).toBe("POST")
    expect(JSON.parse(String(init.body))).toEqual({ name: "ws-alpha", group: "default" })
  })

  it("asks for a tursodb database only when opted in", async () => {
    const fetchImpl = fakeFetch({ status: 200, body: databaseBody })

    await clientWith(fetchImpl).createDatabase("ws-alpha", {
      group: "default",
      useTursoDb: true,
    })

    expect(JSON.parse(String(requestAt(fetchImpl, 0).init.body))).toEqual({
      name: "ws-alpha",
      group: "default",
      use_tursodb: true,
    })
  })

  it("falls back to the existing database when creation conflicts", async () => {
    const fetchImpl = fakeFetch(
      { status: 409, body: { error: "database with name ws-alpha already exists" } },
      { status: 200, body: databaseBody }
    )

    await expect(
      clientWith(fetchImpl).createDatabase("ws-alpha", { group: "default" })
    ).resolves.toEqual(alpha)
    expect(requestAt(fetchImpl, 1).init.method).toBe("GET")
  })

  it("ensures a database by reading first and creating only when missing", async () => {
    const existing = fakeFetch({ status: 200, body: databaseBody })
    await expect(
      clientWith(existing).ensureDatabase("ws-alpha", { group: "default" })
    ).resolves.toEqual(alpha)
    expect(existing).toHaveBeenCalledTimes(1)

    const missing = fakeFetch(
      { status: 404, body: { error: "record not found" } },
      { status: 200, body: databaseBody }
    )
    await expect(
      clientWith(missing).ensureDatabase("ws-alpha", { group: "default" })
    ).resolves.toEqual(alpha)
    expect(requestAt(missing, 1).init.method).toBe("POST")
  })

  it("deletes a database and treats a missing one as already gone", async () => {
    const fetchImpl = fakeFetch(
      { status: 200, body: { database: "ws-alpha" } },
      { status: 404, body: { error: "record not found" } }
    )
    const client = clientWith(fetchImpl)

    await expect(client.deleteDatabase("ws-alpha")).resolves.toBeUndefined()
    await expect(client.deleteDatabase("ws-alpha")).resolves.toBeUndefined()
    expect(requestAt(fetchImpl, 0).init.method).toBe("DELETE")
    expect(requestAt(fetchImpl, 0).url).toBe(
      "https://api.turso.tech/v1/organizations/acme/databases/ws-alpha"
    )
  })

  it("creates a group token with query parameters and no body", async () => {
    const jwt = jwtWith({ exp: 1_800_000_000 })
    const fetchImpl = fakeFetch({ status: 200, body: { jwt } })

    await expect(
      clientWith(fetchImpl).createGroupToken("default", {
        expiration: "7d",
        authorization: "full-access",
      })
    ).resolves.toEqual({ jwt, expiresAt: "2027-01-15T08:00:00.000Z" })

    const { url, init } = requestAt(fetchImpl, 0)
    expect(url).toBe(
      "https://api.turso.tech/v1/organizations/acme/groups/default/auth/tokens?expiration=7d&authorization=full-access"
    )
    expect(init.method).toBe("POST")
    expect(init.body).toBeUndefined()
    expect(init.headers).toEqual({ Authorization: "Bearer platform-token" })
  })

  it("creates a database token with query parameters and no read_attach body", async () => {
    const jwt = jwtWith({ exp: 1_800_000_000, a: "rw" })
    const fetchImpl = fakeFetch({ status: 200, body: { jwt } })

    await expect(
      clientWith(fetchImpl).createDatabaseToken("ws-alpha", {
        expiration: "1d",
        authorization: "read-only",
      })
    ).resolves.toEqual({ jwt, expiresAt: "2027-01-15T08:00:00.000Z" })

    const { url, init } = requestAt(fetchImpl, 0)
    expect(url).toBe(
      "https://api.turso.tech/v1/organizations/acme/databases/ws-alpha/auth/tokens?expiration=1d&authorization=read-only"
    )
    expect(init.body).toBeUndefined()
    expect(JSON.stringify(init)).not.toContain("read_attach")
  })

  it("derives the expiry from the requested lifetime when the JWT has no exp", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 6, 10, 0, 0) })
    try {
      const fetchImpl = fakeFetch(
        { status: 200, body: { jwt: jwtWith({ id: "no-exp" }) } },
        { status: 200, body: { jwt: "not-a-jwt" } }
      )
      const client = clientWith(fetchImpl)
      const options = { expiration: "1d", authorization: "full-access" } as const

      await expect(client.createDatabaseToken("ws-alpha", options)).resolves.toMatchObject({
        expiresAt: "2026-12-07T10:00:00.000Z",
      })
      await expect(client.createGroupToken("default", options)).resolves.toMatchObject({
        expiresAt: "2026-12-07T10:00:00.000Z",
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("surfaces a token failure as a TursoPlatformError", async () => {
    const fetchImpl = fakeFetch({ status: 400, body: { error: "attach is not supported at AWS" } })

    await expect(
      clientWith(fetchImpl).createGroupToken("default", {
        expiration: "7d",
        authorization: "full-access",
      })
    ).rejects.toMatchObject({ name: "TursoPlatformError", status: 400 })
  })

  it("passes an abort signal to every request", async () => {
    const fetchImpl = fakeFetch({ status: 404 })

    await clientWith(fetchImpl).getDatabase("ws-alpha")

    expect(requestAt(fetchImpl, 0).init.signal).toBeInstanceOf(AbortSignal)
  })

  it("aborts a Platform API request that outlives the timeout", async () => {
    const hanging = vi.fn(
      (_url: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
        })
    )
    const client = createTursoPlatformClient({
      organization: "acme",
      apiToken: "platform-token",
      fetchImpl: hanging as unknown as typeof fetch,
      timeoutMs: 20,
    })

    await expect(client.getDatabase("ws-alpha")).rejects.toMatchObject({
      name: "TimeoutError",
    })
  })
})

import { setTimeout as sleep } from "node:timers/promises"
import Database from "better-sqlite3"
import {
  createClient,
  LibsqlError,
  type InStatement,
} from "@tursodatabase/serverless/compat"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createBetterSqliteLibsqlClient,
  isForeignKeyViolation,
  scopeTransactions,
  type LibsqlClient,
} from "../sqlite"
import { enforceForeignKeys, TransactionStreamLostError } from "./cloud-client"

const recordingClient = ({ failMigrate = false } = {}) => {
  const sqlite = new Database(":memory:")
  sqlite.pragma("foreign_keys = OFF")
  const inner = createBetterSqliteLibsqlClient(sqlite)
  const foreignKeysDuringMigrate: number[] = []
  const foreignKeys = () => Number(sqlite.pragma("foreign_keys", { simple: true }))
  const client: LibsqlClient = {
    ...inner,
    migrate: async (statements) => {
      foreignKeysDuringMigrate.push(foreignKeys())
      if (failMigrate) throw new Error("migration failed")
      return inner.migrate(statements)
    },
  }
  return { client, foreignKeys, foreignKeysDuringMigrate }
}

describe("enforceForeignKeys", () => {
  it("turns foreign keys on when the client opens", async () => {
    const { client, foreignKeys } = recordingClient()
    expect(foreignKeys()).toBe(0)

    const enforced = await enforceForeignKeys(client)

    expect(foreignKeys()).toBe(1)
    const { rows } = await enforced.execute("PRAGMA foreign_keys")
    expect(rows[0]?.[0]).toBe(1)
    enforced.close()
  })

  it("migrates with foreign keys off and restores them afterwards", async () => {
    const { client, foreignKeys, foreignKeysDuringMigrate } = recordingClient()
    const enforced = await enforceForeignKeys(client)

    await enforced.migrate(["create table a (id integer primary key)"])

    expect(foreignKeysDuringMigrate).toEqual([0])
    expect(foreignKeys()).toBe(1)
    enforced.close()
  })

  it("restores foreign keys when the migration throws", async () => {
    const { client, foreignKeys, foreignKeysDuringMigrate } = recordingClient({
      failMigrate: true,
    })
    const enforced = await enforceForeignKeys(client)

    await expect(enforced.migrate(["select 1"])).rejects.toThrow("migration failed")

    expect(foreignKeysDuringMigrate).toEqual([0])
    expect(foreignKeys()).toBe(1)
    enforced.close()
  })

  it("restores a setting that was already off", async () => {
    const { client, foreignKeys } = recordingClient()
    const enforced = await enforceForeignKeys(client)
    await enforced.execute("PRAGMA foreign_keys = OFF")

    await enforced.migrate(["create table a (id integer primary key)"])

    expect(foreignKeys()).toBe(0)
    enforced.close()
  })
})

const FOREIGN_KEYS_ON = "PRAGMA foreign_keys = ON"
const transportError = () => new LibsqlError("HTTP error! status: 503", "EXECUTE_ERROR")
const expiredError = () =>
  new LibsqlError("The stream has expired due to inactivity", "EXECUTE_ERROR")

const sqlOf = (statement: InStatement) =>
  typeof statement === "string" ? statement : statement.sql

// A Hrana stream over SQLite: a transport error or an expired baton means the next call lands
// on a fresh stream, which starts with foreign keys off like the Turso server default.
const fakeStream = () => {
  const sqlite = new Database(":memory:")
  sqlite.pragma("foreign_keys = OFF")
  const inner = createBetterSqliteLibsqlClient(sqlite)
  const calls: string[] = []
  const failures: Array<{ sql: string; error: () => Error }> = []

  const failOnce = (sql: string, error: () => Error) => {
    failures.push({ sql, error })
  }
  const maybeFail = (sql: string) => {
    const index = failures.findIndex((failure) => failure.sql === sql)
    if (index === -1) return
    const [failure] = failures.splice(index, 1)
    if (!failure) return
    if (sqlite.inTransaction) sqlite.exec("ROLLBACK")
    sqlite.pragma("foreign_keys = OFF")
    throw failure.error()
  }

  const client: LibsqlClient = {
    ...inner,
    execute: async (statement: InStatement) => {
      const sql = sqlOf(statement)
      calls.push(sql)
      maybeFail(sql)
      return inner.execute(statement)
    },
    batch: async (statements, mode) => {
      const sql = `batch: ${statements.map(sqlOf).join("; ")}`
      calls.push(sql)
      maybeFail(sql)
      return inner.batch(statements, mode)
    },
    transaction: async () => {
      throw new Error("compat transaction() opens a new stream and must not be used")
    },
  }
  const foreignKeys = () => Number(sqlite.pragma("foreign_keys", { simple: true }))
  return { client, calls, failOnce, foreignKeys }
}

describe("enforceForeignKeys after the stream is replaced", () => {
  it("re-enables foreign keys before the next execute after a transport error", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)
    stream.failOnce("select 1", transportError)

    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    expect(stream.foreignKeys()).toBe(0)
    const { rows } = await enforced.execute("PRAGMA foreign_keys")

    expect(rows[0]?.[0]).toBe(1)
    expect(stream.calls).toEqual([
      FOREIGN_KEYS_ON,
      "select 1",
      FOREIGN_KEYS_ON,
      "PRAGMA foreign_keys",
    ])
    enforced.close()
  })

  it("re-enables foreign keys before the next batch after a transport error", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)
    stream.failOnce("batch: select 1", transportError)

    await expect(enforced.batch(["select 1"])).rejects.toThrow("status: 503")
    await enforced.batch(["select 2"])

    expect(stream.calls).toEqual([
      FOREIGN_KEYS_ON,
      "batch: select 1",
      FOREIGN_KEYS_ON,
      "batch: select 2",
    ])
    expect(stream.foreignKeys()).toBe(1)
    enforced.close()
  })

  it("does not retry a SQL error but still re-checks foreign keys on the next call", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)

    await expect(enforced.execute("select * from missing")).rejects.toThrow("no such table")
    await enforced.execute("select 1")

    expect(stream.calls).toEqual([
      FOREIGN_KEYS_ON,
      "select * from missing",
      FOREIGN_KEYS_ON,
      "select 1",
    ])
    enforced.close()
  })

  it("retries a statement once on an expired stream, with foreign keys back on", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)
    stream.failOnce("select 1 as one", expiredError)

    const { rows } = await enforced.execute("select 1 as one")

    expect(rows[0]?.one).toBe(1)
    expect(stream.foreignKeys()).toBe(1)
    expect(stream.calls).toEqual([
      FOREIGN_KEYS_ON,
      "select 1 as one",
      FOREIGN_KEYS_ON,
      "select 1 as one",
    ])
    enforced.close()
  })

  it("retries when re-enabling foreign keys itself meets an expired stream", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)
    stream.failOnce("select 1", transportError)
    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    stream.failOnce(FOREIGN_KEYS_ON, expiredError)

    await enforced.batch(["select 2"])

    expect(stream.calls.slice(2)).toEqual([
      FOREIGN_KEYS_ON,
      FOREIGN_KEYS_ON,
      "batch: select 2",
    ])
    expect(stream.foreignKeys()).toBe(1)
    enforced.close()
  })

  it("gives up after one retry and re-enables foreign keys on the following call", async () => {
    const stream = fakeStream()
    const enforced = await enforceForeignKeys(stream.client)
    stream.failOnce("select 1", expiredError)
    stream.failOnce("select 1", expiredError)

    await expect(enforced.execute("select 1")).rejects.toThrow("expired")
    await enforced.execute("select 2")

    expect(stream.calls).toEqual([
      FOREIGN_KEYS_ON,
      "select 1",
      FOREIGN_KEYS_ON,
      "select 1",
      FOREIGN_KEYS_ON,
      "select 2",
    ])
    enforced.close()
  })
})

const FAMILY_SCHEMA = [
  "create table parent (id integer primary key)",
  "create table child (id integer primary key, parent_id integer not null references parent(id) deferrable initially deferred)",
]

const familyStream = async () => {
  const stream = fakeStream()
  const enforced = await enforceForeignKeys(stream.client)
  for (const statement of FAMILY_SCHEMA) await enforced.execute(statement)
  return { ...stream, enforced }
}

const notWithin = async <T>(ms: number, promise: Promise<T>) =>
  Promise.race([promise, sleep(ms).then(() => "blocked" as const)])

describe("enforceForeignKeys transactions", () => {
  it("re-enables foreign keys before BEGIN and runs every statement on that stream", async () => {
    const { enforced, calls, failOnce } = await familyStream()
    failOnce("select 1", transportError)
    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    calls.length = 0

    const tx = await enforced.transaction("write")
    const { rows } = await tx.execute("PRAGMA foreign_keys")
    await tx.batch([
      "insert into parent (id) values (1)",
      "insert into child (id, parent_id) values (1, 1)",
    ])
    await tx.commit()

    expect(rows[0]?.[0]).toBe(1)
    expect(calls).toEqual([
      FOREIGN_KEYS_ON,
      "BEGIN IMMEDIATE",
      "PRAGMA foreign_keys",
      "insert into parent (id) values (1)",
      "insert into child (id, parent_id) values (1, 1)",
      "COMMIT",
    ])
    expect((await enforced.execute("select count(*) as n from child")).rows[0]?.n).toBe(1)
    enforced.close()
  })

  it("rolls back a transaction", async () => {
    const { enforced, calls } = await familyStream()

    const tx = await enforced.transaction()
    await tx.execute("insert into parent (id) values (1)")
    await tx.rollback()

    expect(calls.slice(-1)).toEqual(["ROLLBACK"])
    expect(tx.closed).toBe(true)
    expect((await enforced.execute("select count(*) as n from parent")).rows[0]?.n).toBe(0)
    enforced.close()
  })

  it("rolls back and releases the client when COMMIT fails", async () => {
    const { enforced, calls } = await familyStream()

    const tx = await enforced.transaction("write")
    await tx.execute("insert into child (id, parent_id) values (1, 404)")
    const failure = await tx.commit().catch((error: unknown) => error)

    expect(isForeignKeyViolation(failure)).toBe(true)
    expect(calls.slice(-2)).toEqual(["COMMIT", "ROLLBACK"])
    const { rows } = await enforced.execute("select count(*) as n from child")
    expect(rows[0]?.n).toBe(0)
    expect(calls.slice(-2)).toEqual([FOREIGN_KEYS_ON, "select count(*) as n from child"])
    enforced.close()
  })

  it("queues outer calls behind an open transaction", async () => {
    const { enforced } = await familyStream()

    const tx = await enforced.transaction("write")
    const outer = enforced.execute("select count(*) as n from parent")
    await tx.execute("insert into parent (id) values (1)")

    expect(await notWithin(50, outer)).toBe("blocked")
    await tx.commit()
    expect((await outer).rows[0]?.n).toBe(1)
    enforced.close()
  })

  it("refuses the outer client from inside its own transaction", async () => {
    const { enforced } = await familyStream()
    const db = scopeTransactions({
      transaction: async (run: () => Promise<void>) => {
        const tx = await enforced.transaction("write")
        try {
          await run()
          await tx.commit()
        } catch (error) {
          await tx.rollback()
          throw error
        }
      },
    })

    await expect(db.transaction(() => enforced.execute("select 1").then(() => undefined))).rejects.toThrow(
      "Cannot use the outer database client inside an active transaction"
    )
    expect((await enforced.execute("select 1 as one")).rows[0]?.one).toBe(1)
    enforced.close()
  })

  it("refuses further statements once the stream drops mid-transaction", async () => {
    const { enforced, calls, failOnce } = await familyStream()

    const tx = await enforced.transaction("write")
    await tx.execute("insert into parent (id) values (1)")
    failOnce("insert into parent (id) values (2)", transportError)
    await expect(tx.execute("insert into parent (id) values (2)")).rejects.toThrow("status: 503")
    await expect(tx.execute("insert into parent (id) values (3)")).rejects.toBeInstanceOf(
      TransactionStreamLostError
    )
    await expect(tx.commit()).rejects.toBeInstanceOf(TransactionStreamLostError)

    expect(calls).not.toContain("insert into parent (id) values (3)")
    expect(calls).not.toContain("COMMIT")
    expect((await enforced.execute("select count(*) as n from parent")).rows[0]?.n).toBe(0)
    enforced.close()
  })
})

type HranaStep = { stmt: { sql: string } }
type HranaCursorRequest = { baton: string | null; batch: { steps: HranaStep[] } }

// Speaks just enough Hrana v3 over `fetch` for the real compat client: every successful cursor
// call hands out a new baton, and a scripted failure drops it like a 503 or an expired stream.
const fakeHrana = () => {
  const requests: Array<{ baton: string | null; sql: string }> = []
  const failures: Array<{ sql: string; response: () => Response }> = []
  let batons = 0

  const ndjson = (lines: unknown[]) =>
    new Response(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)

  const fetchFake = async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body)) as HranaCursorRequest & {
      requests?: Array<{ type: string }>
    }
    if (!url.endsWith("/v3/cursor")) {
      return Response.json({
        baton: null,
        base_url: null,
        results: (body.requests ?? []).map((request) => ({
          type: "ok",
          response: { type: request.type, is_autocommit: true },
        })),
      })
    }
    const sql = body.batch.steps[0]?.stmt.sql ?? ""
    requests.push({ baton: body.baton, sql })
    const index = failures.findIndex((failure) => failure.sql === sql)
    if (index !== -1) {
      const [failure] = failures.splice(index, 1)
      if (failure) return failure.response()
    }
    batons += 1
    return ndjson([
      { baton: `baton-${batons}`, base_url: null },
      { type: "step_begin", step: 0, cols: [] },
      { type: "step_end", step: 0, affected_row_count: 0 },
      { type: "step_begin", step: 1, cols: [] },
      { type: "step_end", step: 1, affected_row_count: 0 },
    ])
  }

  const failOnce = (sql: string, response: () => Response) => {
    failures.push({ sql, response })
  }
  return { fetchFake, requests, failOnce }
}

describe("enforceForeignKeys over the real compat client", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("re-sends PRAGMA foreign_keys = ON on the fresh stream after a 503 drops the baton", async () => {
    const hrana = fakeHrana()
    vi.stubGlobal("fetch", hrana.fetchFake)
    hrana.failOnce("select 1", () => new Response("upstream unavailable", { status: 503 }))
    const enforced = await enforceForeignKeys(
      createClient({ url: "https://test-app.turso.test", authToken: "token" })
    )

    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    await enforced.execute("select 2")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 2" },
    ])
    enforced.close()
  })

  it("retries a statement rejected for an expired stream on a fresh, foreign-key-enabled one", async () => {
    const hrana = fakeHrana()
    vi.stubGlobal("fetch", hrana.fetchFake)
    hrana.failOnce("select 1", () =>
      Response.json({ message: "The stream has expired due to inactivity" }, { status: 400 })
    )
    const enforced = await enforceForeignKeys(
      createClient({ url: "https://test-app.turso.test", authToken: "token" })
    )

    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 1" },
    ])
    enforced.close()
  })
})

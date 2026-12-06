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
    await expect(enforced.execute("select * from missing")).rejects.toThrow("no such table")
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
type HranaRequest = { type: string; sql?: string; batch?: { steps: HranaStep[] } }
type HranaBody = {
  baton: string | null
  batch?: { steps: HranaStep[] }
  requests?: HranaRequest[]
}
type HranaStream = { inTransaction: boolean }

const TRANSACTION_START = /^\s*BEGIN\b/i
const TRANSACTION_END = /^\s*(COMMIT|ROLLBACK)\b/i

// Speaks just enough Hrana v3 over `fetch` for the real compat client: every successful call
// hands out a new baton for the same server stream, the stream tracks whether a transaction is
// open (answering compat's autocommit probes), and a scripted failure stands in for a 503, an
// expired baton or a SQL error.
const fakeHrana = () => {
  const requests: Array<{ baton: string | null; sql: string }> = []
  const pipelines: Array<{ baton: string | null; key: string }> = []
  const failures: Array<{ key: string; response: () => Response }> = []
  const sqlErrors: Array<{ sql: string; message: string; code: string }> = []
  const probeErrors: string[] = []
  const holds: Array<{ key: string; reached: () => void; released: Promise<void> }> = []
  const streams = new Map<string, HranaStream>()
  let batons = 0

  const ndjson = (lines: unknown[]) =>
    new Response(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)

  const streamFor = (baton: string | null): HranaStream =>
    (baton === null ? undefined : streams.get(baton)) ?? { inTransaction: false }

  const handOut = (stream: HranaStream) => {
    batons += 1
    const baton = `baton-${batons}`
    streams.set(baton, stream)
    return baton
  }

  const apply = (stream: HranaStream, sql: string) => {
    for (const statement of sql.split(";")) {
      if (TRANSACTION_START.test(statement)) stream.inTransaction = true
      if (TRANSACTION_END.test(statement)) stream.inTransaction = false
    }
  }

  const take = <T>(queue: T[], matches: (entry: T) => boolean) => {
    const index = queue.findIndex(matches)
    if (index === -1) return undefined
    const [entry] = queue.splice(index, 1)
    return entry
  }

  const probe = (stream: HranaStream, sql: string) =>
    take(probeErrors, (entry) => entry === sql) !== undefined
      ? [{ type: "step_error", step: 1, error: { message: "probe failed" } }]
      : stream.inTransaction
      ? []
      : [
          { type: "step_begin", step: 1, cols: [] },
          { type: "step_end", step: 1, affected_row_count: 0 },
        ]

  const holdFor = async (key: string) => {
    const hold = take(holds, (entry) => entry.key === key)
    if (!hold) return
    hold.reached()
    await hold.released
  }

  const cursor = async (body: HranaBody) => {
    const sql = body.batch?.steps[0]?.stmt.sql ?? ""
    requests.push({ baton: body.baton, sql })
    await holdFor(sql)
    const failure = take(failures, (entry) => entry.key === sql)
    if (failure) return failure.response()
    const stream = streamFor(body.baton)
    const baton = handOut(stream)
    const sqlError = take(sqlErrors, (entry) => entry.sql === sql)
    if (sqlError) {
      return ndjson([
        { baton, base_url: null },
        { type: "step_begin", step: 0, cols: [] },
        {
          type: "step_error",
          step: 0,
          error: { message: sqlError.message, code: sqlError.code },
        },
        ...probe(stream, sql),
      ])
    }
    apply(stream, sql)
    return ndjson([
      { baton, base_url: null },
      { type: "step_begin", step: 0, cols: [] },
      { type: "step_end", step: 0, affected_row_count: 0 },
      ...probe(stream, sql),
    ])
  }

  const pipeline = async (body: HranaBody) => {
    const pipelineRequests = body.requests ?? []
    const key = `pipeline:${pipelineRequests[0]?.type ?? ""}`
    pipelines.push({ baton: body.baton, key })
    await holdFor(key)
    const failure = take(failures, (entry) => entry.key === key)
    if (failure) return failure.response()
    const stream = streamFor(body.baton)
    if (key === "pipeline:close") {
      return Response.json({
        baton: null,
        base_url: null,
        results: [{ type: "ok", response: { type: "close" } }],
      })
    }
    for (const request of pipelineRequests) {
      if (request.sql) apply(stream, request.sql)
      for (const step of request.batch?.steps ?? []) apply(stream, step.stmt.sql)
    }
    return Response.json({
      baton: handOut(stream),
      base_url: null,
      results: pipelineRequests.map((request) => {
        if (request.type === "get_autocommit") {
          return {
            type: "ok",
            response: { type: "get_autocommit", is_autocommit: !stream.inTransaction },
          }
        }
        if (request.type === "batch") {
          const steps = request.batch?.steps ?? []
          return {
            type: "ok",
            response: {
              type: "batch",
              result: {
                step_results: steps.map(() => ({
                  cols: [],
                  rows: [],
                  affected_row_count: 0,
                  last_insert_rowid: null,
                })),
                step_errors: steps.map(() => null),
              },
            },
          }
        }
        return { type: "ok", response: { type: request.type } }
      }),
    })
  }

  const fetchFake = async (input: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as HranaBody
    return String(input).endsWith("/v3/cursor") ? cursor(body) : pipeline(body)
  }

  const failOnce = (key: string, response: () => Response) => {
    failures.push({ key, response })
  }
  const sqlErrorOnce = (sql: string, message: string, code: string) => {
    sqlErrors.push({ sql, message, code })
  }
  const probeErrorOnce = (sql: string) => {
    probeErrors.push(sql)
  }
  const holdOnce = (key: string) => {
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    holds.push({ key, reached: reached.resolve, released: released.promise })
    return { reached: reached.promise, release: released.resolve }
  }
  return {
    fetchFake,
    requests,
    pipelines,
    failOnce,
    sqlErrorOnce,
    probeErrorOnce,
    holdOnce,
  }
}

const unavailable = () => new Response("upstream unavailable", { status: 503 })
const invalidBaton = () => new Response("Received an invalid baton", { status: 400 })

const compatClient = () =>
  createClient({ url: "https://test-app.turso.test", authToken: "token" })

describe("enforceForeignKeys over the real compat client", () => {
  const stubHrana = () => {
    const hrana = fakeHrana()
    vi.stubGlobal("fetch", hrana.fetchFake)
    return hrana
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("re-sends PRAGMA foreign_keys = ON on the fresh stream after a 503 drops the baton", async () => {
    const hrana = stubHrana()
    hrana.failOnce("select 1", unavailable)
    const enforced = await enforceForeignKeys(compatClient())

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
    const hrana = stubHrana()
    hrana.failOnce("select 1", () =>
      Response.json({ message: "The stream has expired due to inactivity" }, { status: 400 })
    )
    const enforced = await enforceForeignKeys(compatClient())

    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 1" },
    ])
    enforced.close()
  })

  it("retries a plain-text 400 invalid baton once on execute", async () => {
    const hrana = stubHrana()
    hrana.failOnce("select 1", invalidBaton)
    const enforced = await enforceForeignKeys(compatClient())

    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 1" },
    ])
    enforced.close()
  })

  it("retries a plain-text 400 invalid baton once on BEGIN", async () => {
    const hrana = stubHrana()
    hrana.failOnce("BEGIN IMMEDIATE", invalidBaton)
    const enforced = await enforceForeignKeys(compatClient())

    const tx = await enforced.transaction("write")
    await tx.commit()

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "BEGIN IMMEDIATE" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "BEGIN IMMEDIATE" },
      { baton: "baton-3", sql: "COMMIT" },
    ])
    enforced.close()
  })

  it("retries a documented 404 expired stream once", async () => {
    const hrana = stubHrana()
    hrana.failOnce("select 1", () => Response.json({ error: "stream expired" }, { status: 404 }))
    const enforced = await enforceForeignKeys(compatClient())

    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 1" },
    ])
    enforced.close()
  })

  it("retries a batch once when the pipeline rejects a reused baton with a 400", async () => {
    const hrana = stubHrana()
    hrana.failOnce("pipeline:batch", invalidBaton)
    const enforced = await enforceForeignKeys(compatClient())

    await enforced.batch(["select 1"])

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: null, sql: FOREIGN_KEYS_ON },
    ])
    expect(hrana.pipelines).toEqual([
      { baton: "baton-1", key: "pipeline:batch" },
      { baton: "baton-2", key: "pipeline:batch" },
    ])
    enforced.close()
  })

  it("does not retry a 400 on a brand-new stream", async () => {
    const hrana = stubHrana()
    hrana.failOnce("select 1", unavailable)
    const enforced = await enforceForeignKeys(compatClient())
    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    hrana.failOnce(FOREIGN_KEYS_ON, invalidBaton)

    await expect(enforced.execute("select 2")).rejects.toThrow("status: 400")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
    ])
    enforced.close()
  })

  it("replaces an idle stream before sending, without a failed round trip", async () => {
    const hrana = stubHrana()
    let clock = 0
    const enforced = await enforceForeignKeys(compatClient(), { nowMs: () => clock })
    clock = 7_999
    await enforced.execute("select 1")

    clock += 8_000
    await enforced.execute("select 2")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-3", sql: "select 2" },
    ])
    expect(hrana.pipelines).toEqual([{ baton: "baton-2", key: "pipeline:close" }])
    enforced.close()
  })

  it("never sends a statement queued behind one that lost the transaction stream", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    hrana.failOnce("insert into parent (id) values (1)", unavailable)

    const first = tx.execute("insert into parent (id) values (1)")
    const second = tx.execute("insert into parent (id) values (2)")

    await expect(first).rejects.toThrow("status: 503")
    await expect(second).rejects.toBeInstanceOf(TransactionStreamLostError)
    await expect(tx.commit()).rejects.toBeInstanceOf(TransactionStreamLostError)
    expect(hrana.requests.map(({ sql }) => sql)).not.toContain(
      "insert into parent (id) values (2)"
    )
    enforced.close()
  })

  it("refuses queued statements when compat loses the stream after a statement succeeded", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    hrana.probeErrorOnce("insert into parent (id) values (1)")
    hrana.failOnce("pipeline:get_autocommit", unavailable)

    const first = tx.execute("insert into parent (id) values (1)")
    const second = tx.execute("insert into parent (id) values (2)")

    await expect(first).rejects.toBeInstanceOf(TransactionStreamLostError)
    await expect(second).rejects.toBeInstanceOf(TransactionStreamLostError)
    await expect(tx.execute("insert into parent (id) values (2)")).rejects.toBeInstanceOf(
      TransactionStreamLostError
    )
    await expect(tx.commit()).rejects.toBeInstanceOf(TransactionStreamLostError)
    expect(hrana.requests.map(({ sql }) => sql)).not.toContain(
      "insert into parent (id) values (2)"
    )
    expect(hrana.requests.map(({ sql }) => sql)).not.toContain("COMMIT")
    enforced.close()
  })

  it("re-enables foreign keys after compat drops the baton on a statement that succeeded", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    hrana.probeErrorOnce("select 1")
    hrana.failOnce("pipeline:get_autocommit", unavailable)
    await enforced.execute("select 1")
    await enforced.execute("select 2")
    hrana.probeErrorOnce("select 3")
    hrana.failOnce("pipeline:get_autocommit", unavailable)
    await enforced.execute("select 3")

    const tx = await enforced.transaction("write")
    await tx.commit()

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-3", sql: "select 2" },
      { baton: "baton-4", sql: "select 3" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-6", sql: "BEGIN IMMEDIATE" },
      { baton: "baton-7", sql: "COMMIT" },
    ])
    enforced.close()
  })

  it("re-enables foreign keys after compat drops the baton on a COMMIT that succeeded", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    hrana.probeErrorOnce("COMMIT")
    hrana.failOnce("pipeline:get_autocommit", unavailable)
    await tx.commit()

    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "BEGIN IMMEDIATE" },
      { baton: "baton-2", sql: "COMMIT" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-4", sql: "select 1" },
    ])
    enforced.close()
  })

  it("refuses to run SQL when enabling foreign keys leaves compat without a baton", async () => {
    const hrana = stubHrana()
    hrana.failOnce("select 1", unavailable)
    const enforced = await enforceForeignKeys(compatClient())
    await expect(enforced.execute("select 1")).rejects.toThrow("status: 503")
    hrana.probeErrorOnce(FOREIGN_KEYS_ON)
    hrana.failOnce("pipeline:get_autocommit", unavailable)

    await expect(enforced.execute("select 2")).rejects.toBeInstanceOf(LibsqlError)
    await enforced.execute("select 3")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-3", sql: "select 3" },
    ])
    enforced.close()
  })

  it("rejects a transaction whose BEGIN lost the baton and releases the client", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    hrana.probeErrorOnce("BEGIN IMMEDIATE")
    hrana.failOnce("pipeline:get_autocommit", unavailable)

    await expect(enforced.transaction("write")).rejects.toBeInstanceOf(
      TransactionStreamLostError
    )
    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "BEGIN IMMEDIATE" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-3", sql: "select 1" },
    ])
    enforced.close()
  })

  it.each([
    "value has already been used",
    "The stream has expired due to inactivity",
  ])("never retries a SQL error whose message reads %j", async (message) => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const update = "update parent set id = 2 where id = 1"
    hrana.sqlErrorOnce(update, message, "SQLITE_CONSTRAINT")

    await expect(enforced.execute(update)).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" })

    expect(hrana.requests.filter(({ sql }) => sql === update)).toHaveLength(1)
    enforced.close()
  })

  it("replaces an idle stream after a client-side error left compat's baton in place", async () => {
    const hrana = stubHrana()
    let clock = 0
    const enforced = await enforceForeignKeys(compatClient(), { nowMs: () => clock })

    clock = 1
    await expect(enforced.execute("select ?", [Number.NaN])).rejects.toThrow("finite numbers")
    clock += 8_000
    await enforced.execute("select 2")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-2", sql: "select 2" },
    ])
    expect(hrana.pipelines).toEqual([{ baton: "baton-1", key: "pipeline:close" }])
    enforced.close()
  })

  it("closes the baton an in-flight call returns, and refuses new calls while closing", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const hold = hrana.holdOnce("select 1")
    const inFlight = enforced.execute("select 1")
    await hold.reached

    const closing = enforced.closeAsync()
    await expect(enforced.execute("select 2")).rejects.toMatchObject({ code: "CLIENT_CLOSED" })
    await expect(enforced.transaction("write")).rejects.toMatchObject({ code: "CLIENT_CLOSED" })
    expect(await notWithin(50, closing)).toBe("blocked")

    hold.release()
    await inFlight
    await closing

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "select 1" },
    ])
    expect(hrana.pipelines).toEqual([{ baton: "baton-2", key: "pipeline:close" }])
  })

  it("stops waiting on a hung call after the close timeout", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient(), { closeTimeoutMs: 50 })
    const hold = hrana.holdOnce("select 1")
    const inFlight = enforced.execute("select 1")
    await hold.reached

    const startedAt = performance.now()
    await enforced.closeAsync()

    expect(performance.now() - startedAt).toBeLessThan(500)
    hold.release()
    await inFlight
  })

  it("stops waiting on a hung remote close after the close timeout", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient(), { closeTimeoutMs: 50 })
    const hold = hrana.holdOnce("pipeline:close")

    const startedAt = performance.now()
    await enforced.closeAsync()

    expect(performance.now() - startedAt).toBeLessThan(500)
    expect(hrana.pipelines[0]).toEqual({ baton: "baton-1", key: "pipeline:close" })
    hold.release()
  })

  it("refuses the next statement when compat drops the transaction after a SQL error", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    hrana.sqlErrorOnce(
      "insert into child (id, parent_id) values (1, 404)",
      "FOREIGN KEY constraint failed",
      "SQLITE_CONSTRAINT"
    )
    hrana.failOnce("pipeline:get_autocommit", unavailable)

    await expect(
      tx.execute("insert into child (id, parent_id) values (1, 404)")
    ).rejects.toThrow("FOREIGN KEY constraint failed")
    await expect(tx.execute("select 1")).rejects.toBeInstanceOf(TransactionStreamLostError)

    expect(hrana.requests.map(({ sql }) => sql)).not.toContain("select 1")
    await tx.rollback()
    enforced.close()
  })

  it("keeps the transaction after a SQL error while compat still tracks it", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    hrana.sqlErrorOnce(
      "insert into child (id, parent_id) values (1, 404)",
      "FOREIGN KEY constraint failed",
      "SQLITE_CONSTRAINT"
    )

    await expect(
      tx.execute("insert into child (id, parent_id) values (1, 404)")
    ).rejects.toThrow("FOREIGN KEY constraint failed")
    await tx.execute("select 1")
    await tx.commit()

    expect(hrana.requests.map(({ sql }) => sql).slice(-2)).toEqual(["select 1", "COMMIT"])
    enforced.close()
  })

  it("runs a multi-statement script inside the transaction through compat's sequence", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())

    const tx = await enforced.transaction("write")
    await tx.executeMultiple("SELECT 1; SELECT 2")
    await tx.commit()

    expect(hrana.pipelines).toEqual([{ baton: "baton-2", key: "pipeline:sequence" }])
    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "BEGIN IMMEDIATE" },
      { baton: "baton-3", sql: "COMMIT" },
    ])
    enforced.close()
  })

  it("replaces the stream when ROLLBACK fails so the transaction cannot leak", async () => {
    const hrana = stubHrana()
    const enforced = await enforceForeignKeys(compatClient())
    const tx = await enforced.transaction("write")
    await tx.execute("insert into parent (id) values (1)")
    hrana.sqlErrorOnce("ROLLBACK", "database is locked", "SQLITE_BUSY")

    await tx.rollback()
    await enforced.execute("select 1")

    expect(hrana.requests).toEqual([
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-1", sql: "BEGIN IMMEDIATE" },
      { baton: "baton-2", sql: "insert into parent (id) values (1)" },
      { baton: "baton-3", sql: "ROLLBACK" },
      { baton: null, sql: FOREIGN_KEYS_ON },
      { baton: "baton-6", sql: "select 1" },
    ])
    expect(hrana.pipelines).toEqual([
      { baton: "baton-4", key: "pipeline:get_autocommit" },
      { baton: "baton-5", key: "pipeline:close" },
    ])
    enforced.close()
  })
})

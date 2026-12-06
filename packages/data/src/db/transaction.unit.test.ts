import { AsyncLocalStorage } from "node:async_hooks"
import { describe, expect, it, vi } from "vitest"
import {
  createWithTransaction,
  isBusyError,
  NestedTransactionError,
} from "./transaction"
import type { DataDb, DataTx } from "./types"

type TransactionCall = (
  fn: (tx: DataTx) => Promise<unknown>,
  config?: { behavior?: string }
) => Promise<unknown>

const fakeTx = {} as DataTx

const fakeDb = (transaction: TransactionCall) => {
  const spy = vi.fn(transaction)
  return { db: { transaction: spy } as unknown as DataDb, spy }
}

const passThrough: TransactionCall = (fn) => fn(fakeTx)

const busyWrapped = () =>
  Object.assign(new Error("Failed query: insert into activities"), {
    name: "DrizzleQueryError",
    cause: Object.assign(new Error("database is busy"), {
      code: "SQLITE_BUSY",
      rawCode: 5,
    }),
  })

const scope = () => new AsyncLocalStorage<ReadonlySet<DataDb>>()

const fast = { baseDelayMs: 0 }

describe("createWithTransaction", () => {
  it("opens every transaction with BEGIN IMMEDIATE", async () => {
    const { db, spy } = fakeDb(passThrough)
    const withTransaction = createWithTransaction(db, scope(), fast)

    await expect(withTransaction(async () => "done")).resolves.toBe("done")

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[1]).toEqual({ behavior: "immediate" })
  })

  it("retries a busy error wrapped in the cause chain and then succeeds", async () => {
    let calls = 0
    const { db, spy } = fakeDb(async (fn) => {
      calls += 1
      if (calls < 3) throw busyWrapped()
      return fn(fakeTx)
    })
    const withTransaction = createWithTransaction(db, scope(), fast)
    const body = vi.fn(async () => "committed")

    await expect(withTransaction(body)).resolves.toBe("committed")

    expect(spy).toHaveBeenCalledTimes(3)
    expect(body).toHaveBeenCalledTimes(1)
  })

  it("rethrows the busy error once the attempts run out", async () => {
    const { db, spy } = fakeDb(async () => {
      throw busyWrapped()
    })
    const withTransaction = createWithTransaction(db, scope(), {
      ...fast,
      maxAttempts: 4,
    })

    await expect(withTransaction(async () => "never")).rejects.toMatchObject({
      name: "DrizzleQueryError",
      cause: { code: "SQLITE_BUSY" },
    })
    expect(spy).toHaveBeenCalledTimes(4)
  })

  it("does not retry an error that is not a lock conflict", async () => {
    const { db, spy } = fakeDb(async () => {
      throw Object.assign(new Error("UNIQUE constraint failed"), {
        code: "SQLITE_CONSTRAINT",
        rawCode: 19,
      })
    })
    const withTransaction = createWithTransaction(db, scope(), fast)

    await expect(withTransaction(async () => "never")).rejects.toThrow(
      "UNIQUE constraint failed"
    )
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it("still rejects a nested call on the same database", async () => {
    const { db } = fakeDb(passThrough)
    const withTransaction = createWithTransaction(db, scope(), fast)

    await expect(
      withTransaction(() => withTransaction(async () => "nested"))
    ).rejects.toBeInstanceOf(NestedTransactionError)
  })
})

describe("isBusyError", () => {
  it("recognises busy and locked errors by code, raw code or message", () => {
    expect(isBusyError(busyWrapped())).toBe(true)
    expect(isBusyError({ code: "SQLITE_LOCKED" })).toBe(true)
    expect(isBusyError({ rawCode: 517 })).toBe(true)
    expect(isBusyError(new Error("database table is locked"))).toBe(true)
    expect(isBusyError(new Error("SQLITE_BUSY: cannot commit"))).toBe(true)
  })

  it("rejects other errors and survives cyclic causes", () => {
    const cyclic: { message: string; cause?: unknown } = { message: "loop" }
    cyclic.cause = cyclic

    expect(isBusyError(new Error("no such table: areas"))).toBe(false)
    expect(isBusyError({ rawCode: 19 })).toBe(false)
    expect(isBusyError(cyclic)).toBe(false)
    expect(isBusyError(null)).toBe(false)
    expect(isBusyError("SQLITE_BUSY")).toBe(false)
  })
})

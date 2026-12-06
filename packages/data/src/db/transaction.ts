import type { DataDb, DataTx } from "./types"

export type WithTransaction = <T>(fn: (tx: DataTx) => Promise<T>) => Promise<T>

export type TransactionScope = {
  getStore: () => ReadonlySet<DataDb> | undefined
  run: <R>(store: ReadonlySet<DataDb>, fn: () => R) => R
}

export type TransactionRetryOptions = {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
}

export class NestedTransactionError extends Error {
  constructor() {
    super(
      "withTransaction was called inside another transaction on the same database. Use the tx passed to the outer callback."
    )
    this.name = "NestedTransactionError"
  }
}

const BUSY_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"])
const BUSY_RAW_CODES = new Set([5, 6])
const BUSY_MESSAGE =
  /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i

const isBusyLink = (error: object) => {
  const { code, rawCode, message } = error as {
    code?: unknown
    rawCode?: unknown
    message?: unknown
  }
  if (typeof code === "string" && BUSY_CODES.has(code)) return true
  // Extended result codes (e.g. SQLITE_BUSY_SNAPSHOT = 517) keep the primary code in the low byte.
  if (typeof rawCode === "number" && BUSY_RAW_CODES.has(rawCode & 0xff)) return true
  return typeof message === "string" && BUSY_MESSAGE.test(message)
}

// Drizzle wraps driver errors (DrizzleQueryError), so the SQLite code sits somewhere down the cause chain.
export const isBusyError = (error: unknown): boolean => {
  const seen = new Set<object>()
  let current: unknown = error
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    if (isBusyLink(current)) return true
    seen.add(current)
    current = (current as { cause?: unknown }).cause
  }
  return false
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

const backoffMs = (attempt: number, baseDelayMs: number, maxDelayMs: number) => {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
  return ceiling / 2 + Math.random() * (ceiling / 2)
}

export const createWithTransaction = (
  db: DataDb,
  scope: TransactionScope,
  {
    maxAttempts = 8,
    baseDelayMs = 50,
    maxDelayMs = 2000,
  }: TransactionRetryOptions = {}
): WithTransaction => {
  let queue: Promise<unknown> = Promise.resolve()

  // BEGIN IMMEDIATE takes the write lock up front: two connections that each upgrade a
  // deferred read lock to a write lock deadlock with SQLITE_BUSY instead of waiting.
  const runWithRetry = async <T>(fn: (tx: DataTx) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.transaction((tx) => fn(tx), { behavior: "immediate" })
      } catch (error) {
        if (attempt >= maxAttempts || !isBusyError(error)) throw error
        await sleep(backoffMs(attempt, baseDelayMs, maxDelayMs))
      }
    }
  }

  return <T>(fn: (tx: DataTx) => Promise<T>) => {
    const active = scope.getStore()
    if (active?.has(db)) return Promise.reject(new NestedTransactionError())

    const store = new Set(active).add(db)
    const result = queue.then(() => scope.run(store, () => runWithRetry(fn)))
    queue = result.catch(() => undefined)
    return result
  }
}

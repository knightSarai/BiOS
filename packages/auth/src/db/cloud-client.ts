import {
  LibsqlError,
  type InArgs,
  type InStatement,
  type ResultSet,
  type Transaction,
  type TransactionMode,
} from "@tursodatabase/serverless/compat"
import {
  beginFor,
  createLock,
  createTransactionGuard,
  type LibsqlClient,
} from "../sqlite"

const STREAM_EXPIRED_PATTERN =
  /stream has expired|STREAM_EXPIRED|invalid baton|baton.*(expired|invalid|not found)|stream for this baton was closed/i
const REJECTED_REQUEST_PATTERN = /HTTP error! status: (400|404)\b/i
const SQL_ERROR_CODE_PATTERN = /^SQL(ITE)?_/
const MAX_CAUSE_DEPTH = 5

export const DEFAULT_IDLE_RESET_MS = 8_000
export const DEFAULT_CLOSE_TIMEOUT_MS = 2_000

export type CloudLibsqlClient = LibsqlClient & {
  executeMultiple?: (sql: string) => Promise<void>
  reconnect?: () => void
}

export type CloudClient = LibsqlClient & { closeAsync: () => Promise<void> }

export type EnforceForeignKeysOptions = {
  idleResetMs?: number
  closeTimeoutMs?: number
  nowMs?: () => number
}

type CompatSession = {
  inTransaction?: unknown
  baton?: unknown
  close?: () => Promise<void>
}

const causeChain = (error: unknown): unknown[] => {
  const chain: unknown[] = []
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined; depth += 1) {
    chain.push(current)
    current = current instanceof Error ? current.cause : undefined
  }
  return chain
}

const codeOf = (link: unknown) => {
  if (!(link instanceof Error)) return undefined
  const { code } = link as { code?: unknown }
  return typeof code === "string" ? code : undefined
}

const textsOf = (error: unknown) =>
  causeChain(error).flatMap((link) => [
    link instanceof Error ? link.message : String(link),
    codeOf(link) ?? "",
  ])

export const isStreamExpiredError = (error: unknown) =>
  textsOf(error).some((text) => STREAM_EXPIRED_PATTERN.test(text))

const isSqlError = (error: unknown) =>
  causeChain(error).some((link) => SQL_ERROR_CODE_PATTERN.test(codeOf(link) ?? ""))

// Hrana reports SQL errors inside a 200 response, so a 400/404 on a request that carried an
// existing baton means the server refused that baton before running anything. Compat drops
// the response body (pipeline) or keeps only a JSON `message` (cursor), so the status is often
// all that is left of "invalid baton". A SQL error may have already changed rows (a trigger
// raising after an UPDATE), so its message never counts, whatever it says.
const isPreExecutionBatonError = (error: unknown, carriedBaton: boolean) =>
  carriedBaton &&
  !isSqlError(error) &&
  (isStreamExpiredError(error) ||
    textsOf(error).some((text) => REJECTED_REQUEST_PATTERN.test(text)))

const sessionOf = (client: CloudLibsqlClient): CompatSession | undefined => {
  const { session } = client as { session?: unknown }
  return typeof session === "object" && session !== null
    ? (session as CompatSession)
    : undefined
}

// Compat keeps its baton through client-side errors that never reach the network, so its own
// baton says whether a server stream is still held; clients without one rely on our tracking.
const hasActiveBaton = (client: CloudLibsqlClient, hasLiveStream: boolean) => {
  const session = sessionOf(client)
  return session === undefined ? hasLiveStream : session.baton != null
}

// Compat clears the baton and reports autocommit when its follow-up `get_autocommit` request
// fails, both while rethrowing a SQL error and while resolving a statement that succeeded.
const transactionDropped = (client: CloudLibsqlClient) => {
  const session = sessionOf(client)
  return session !== undefined && (session.inTransaction === false || session.baton == null)
}

const readForeignKeys = async (client: LibsqlClient) => {
  const { rows } = await client.execute("PRAGMA foreign_keys")
  return Number(rows[0]?.[0] ?? 0) === 1
}

const runStatement = (
  client: LibsqlClient,
  statement: InStatement,
  args?: InArgs
) =>
  typeof statement === "string"
    ? client.execute(statement, args)
    : client.execute(statement)

export class TransactionStreamLostError extends Error {
  constructor(cause: unknown) {
    super("The database connection was lost mid-transaction; the transaction was rolled back", {
      cause,
    })
    this.name = "TransactionStreamLostError"
  }
}

// `PRAGMA foreign_keys` lives on the server-side Hrana stream. Compat silently opens a fresh
// stream (server default: off) after any transport error or idle expiry, and its own
// `transaction()` always opens a new one, so every call runs on the one client stream behind a
// lock and re-enables foreign keys whenever that stream may have been replaced. The server
// expires a stream after 10s idle, so an idle stream is replaced before use, and a stale baton
// is rejected before any SQL runs, so that one error is retried once.
// Migrations switch them off so a table rebuild (DROP TABLE users) never cascade-deletes child
// rows, then restore whatever was set before.
export const enforceForeignKeys = async (
  client: CloudLibsqlClient,
  {
    idleResetMs = DEFAULT_IDLE_RESET_MS,
    closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
    nowMs = () => performance.now(),
  }: EnforceForeignKeysOptions = {}
): Promise<CloudClient> => {
  const acquire = createLock()
  const guard = createTransactionGuard()
  let needsForeignKeys = true
  let hasLiveStream = false
  let lastActivityAtMs: number | null = null
  let clientClosed = false

  const forgetStream = () => {
    needsForeignKeys = true
    hasLiveStream = false
    lastActivityAtMs = null
  }

  // Compat may clear its baton while resolving a statement that succeeded, so the next call
  // lands on a fresh stream that must have foreign keys re-enabled first.
  const markActive = () => {
    if (!hasActiveBaton(client, true)) {
      forgetStream()
      return
    }
    hasLiveStream = true
    lastActivityAtMs = nowMs()
  }

  const resetStream = () => {
    if (!clientClosed) client.reconnect?.()
    forgetStream()
  }

  const resetIfIdle = () => {
    if (
      hasActiveBaton(client, hasLiveStream) &&
      lastActivityAtMs !== null &&
      nowMs() - lastActivityAtMs >= idleResetMs
    ) {
      resetStream()
    }
  }

  const assertClientOpen = () => {
    if (clientClosed) throw new LibsqlError("Client is closed", "CLIENT_CLOSED")
  }

  const withLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    guard.assertOutsideOwnTransaction()
    assertClientOpen()
    const release = await acquire()
    try {
      assertClientOpen()
      return await operation()
    } finally {
      release()
    }
  }

  const withForeignKeys = async <T>(operation: () => Promise<T>): Promise<T> => {
    resetIfIdle()
    const carriedBaton = hasActiveBaton(client, hasLiveStream)
    const attempt = async () => {
      try {
        if (needsForeignKeys || !hasActiveBaton(client, hasLiveStream)) {
          await client.execute("PRAGMA foreign_keys = ON")
          if (!hasActiveBaton(client, true)) {
            forgetStream()
            throw new LibsqlError(
              "Failed to establish foreign-key-enforced database stream",
              "EXECUTE_ERROR"
            )
          }
          needsForeignKeys = false
          hasLiveStream = true
        }
        const result = await operation()
        markActive()
        return result
      } catch (error) {
        needsForeignKeys = true
        if (!isSqlError(error)) hasLiveStream = false
        throw error
      }
    }
    try {
      return await attempt()
    } catch (error) {
      if (!isPreExecutionBatonError(error, carriedBaton)) throw error
      forgetStream()
      return attempt()
    }
  }

  const migrate: LibsqlClient["migrate"] = (statements) =>
    withLock(async () => {
      const previous = await withForeignKeys(() => readForeignKeys(client))
      try {
        await client.execute("PRAGMA foreign_keys = OFF")
        const results = await client.migrate(statements)
        markActive()
        return results
      } catch (error) {
        if (!isSqlError(error)) hasLiveStream = false
        throw error
      } finally {
        await client
          .execute(`PRAGMA foreign_keys = ${previous ? "ON" : "OFF"}`)
          .catch(() => {
            needsForeignKeys = true
          })
      }
    })

  const transaction = async (mode?: TransactionMode): Promise<Transaction> => {
    guard.assertOutsideOwnTransaction()
    assertClientOpen()
    const release = await acquire()
    try {
      assertClientOpen()
      await withForeignKeys(() => client.execute(beginFor(mode)))
    } catch (error) {
      release()
      throw error
    }
    if (transactionDropped(client)) {
      forgetStream()
      release()
      throw new TransactionStreamLostError(new Error("Transaction stream was lost during BEGIN"))
    }
    const leave = guard.enter()
    const acquireTx = createLock()

    let closed = false
    let lostWith: TransactionStreamLostError | null = null

    const serially = async <T>(operation: () => Promise<T>): Promise<T> => {
      const releaseTx = await acquireTx()
      try {
        return await operation()
      } finally {
        releaseTx()
      }
    }

    const assertOpen = () => {
      if (closed) throw new Error("The transaction is closed")
      if (lostWith) throw lostWith
    }

    const loseStream = (cause: unknown) => {
      needsForeignKeys = true
      hasLiveStream = false
      lastActivityAtMs = null
      lostWith = new TransactionStreamLostError(cause)
      return lostWith
    }

    // Once the stream drops (or compat stops tracking the transaction) the server has rolled
    // back, so later statements would autocommit on a fresh stream; they fail instead. Compat
    // can lose the stream after a statement succeeded (its autocommit probe and fallback both
    // failed), so success is checked too, before the next queued statement may run.
    const runInTransaction = async <T>(operation: () => Promise<T>): Promise<T> => {
      assertOpen()
      let result: T
      try {
        result = await operation()
      } catch (error) {
        needsForeignKeys = true
        if (!isSqlError(error) || transactionDropped(client)) loseStream(error)
        throw error
      }
      if (transactionDropped(client)) {
        throw loseStream(new Error("Transaction stream was lost after statement"))
      }
      markActive()
      return result
    }

    const runMultiple = async (sql: string) => {
      if (client.executeMultiple) {
        await client.executeMultiple(sql)
        return
      }
      await client.execute(sql)
    }

    const rollbackQuietly = async () => {
      try {
        await client.execute("ROLLBACK")
      } catch {
        resetStream()
      }
    }

    const finish = (sql: "COMMIT" | "ROLLBACK") =>
      serially(async () => {
        if (closed) return
        closed = true
        leave()
        try {
          if (sql === "ROLLBACK" || lostWith) {
            await rollbackQuietly()
            if (sql === "COMMIT" && lostWith) throw lostWith
            return
          }
          try {
            await client.execute("COMMIT")
            markActive()
          } catch (error) {
            needsForeignKeys = true
            await rollbackQuietly()
            throw error
          }
        } finally {
          release()
        }
      })

    return {
      execute: (statement) =>
        serially(() => runInTransaction(() => client.execute(statement))),
      batch: (statements) =>
        serially(async () => {
          const results: ResultSet[] = []
          for (const statement of statements) {
            results.push(await runInTransaction(() => client.execute(statement)))
          }
          return results
        }),
      executeMultiple: (sql) => serially(() => runInTransaction(() => runMultiple(sql))),
      commit: () => finish("COMMIT"),
      rollback: () => finish("ROLLBACK"),
      close: () => {
        void finish("ROLLBACK")
      },
      get closed() {
        return closed
      },
    }
  }

  // In-flight calls finish first so the baton closed is the latest one, not one already spent.
  // A stalled request or close must not hold up shutdown, so the wait is bounded.
  const closeAsync = async () => {
    clientClosed = true
    const drainAndCloseSession = async () => {
      const release = await acquire()
      try {
        await sessionOf(client)
          ?.close?.()
          .catch(() => undefined)
      } finally {
        release()
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, closeTimeoutMs)
      timer.unref()
    })
    try {
      await Promise.race([drainAndCloseSession(), timedOut])
    } finally {
      clearTimeout(timer)
      client.close()
    }
  }

  await withLock(() => withForeignKeys(async () => undefined))

  return {
    execute: (statement: InStatement, args?: InArgs) =>
      withLock(() => withForeignKeys(() => runStatement(client, statement, args))),
    batch: (statements, mode) =>
      withLock(() => withForeignKeys(() => client.batch(statements, mode))),
    migrate,
    transaction,
    close: () => {
      clientClosed = true
      client.close()
    },
    closeAsync,
  }
}

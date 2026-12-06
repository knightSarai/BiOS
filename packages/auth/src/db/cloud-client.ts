import type {
  InArgs,
  InStatement,
  ResultSet,
  Transaction,
  TransactionMode,
} from "@tursodatabase/serverless/compat"
import {
  beginFor,
  createLock,
  createTransactionGuard,
  type LibsqlClient,
} from "../sqlite"

const STREAM_EXPIRED_PATTERN =
  /stream.*expired|baton.*(expired|invalid|not found)|STREAM_EXPIRED/i
const SQL_ERROR_CODE_PATTERN = /^SQL(ITE)?_/
const MAX_CAUSE_DEPTH = 5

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

export const isStreamExpiredError = (error: unknown) =>
  causeChain(error).some((link) =>
    [link instanceof Error ? link.message : String(link), codeOf(link) ?? ""].some(
      (text) => STREAM_EXPIRED_PATTERN.test(text)
    )
  )

const isSqlError = (error: unknown) =>
  causeChain(error).some((link) => SQL_ERROR_CODE_PATTERN.test(codeOf(link) ?? ""))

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
// lock and re-enables foreign keys whenever that stream may have been replaced. An expired
// stream is rejected before any SQL runs, so that one error is retried once.
// Migrations switch them off so a table rebuild (DROP TABLE users) never cascade-deletes child
// rows, then restore whatever was set before.
export const enforceForeignKeys = async (
  client: LibsqlClient
): Promise<LibsqlClient> => {
  const acquire = createLock()
  const guard = createTransactionGuard()
  let needsForeignKeys = true

  const withLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    guard.assertOutsideOwnTransaction()
    const release = await acquire()
    try {
      return await operation()
    } finally {
      release()
    }
  }

  const withForeignKeys = async <T>(operation: () => Promise<T>): Promise<T> => {
    const attempt = async () => {
      try {
        if (needsForeignKeys) {
          await client.execute("PRAGMA foreign_keys = ON")
          needsForeignKeys = false
        }
        return await operation()
      } catch (error) {
        needsForeignKeys = true
        throw error
      }
    }
    try {
      return await attempt()
    } catch (error) {
      if (!isStreamExpiredError(error)) throw error
      return attempt()
    }
  }

  const migrate: LibsqlClient["migrate"] = (statements) =>
    withLock(async () => {
      const previous = await withForeignKeys(() => readForeignKeys(client))
      try {
        await client.execute("PRAGMA foreign_keys = OFF")
        return await client.migrate(statements)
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
    const release = await acquire()
    try {
      await withForeignKeys(() => client.execute(beginFor(mode)))
    } catch (error) {
      release()
      throw error
    }
    const leave = guard.enter()

    let closed = false
    let lostWith: TransactionStreamLostError | null = null

    const assertOpen = () => {
      if (closed) throw new Error("The transaction is closed")
      if (lostWith) throw lostWith
    }

    // A transport error drops the stream and the server rolls the transaction back, so later
    // statements would autocommit on a fresh stream; they fail instead.
    const inTransaction = async (statement: InStatement): Promise<ResultSet> => {
      assertOpen()
      try {
        return await client.execute(statement)
      } catch (error) {
        needsForeignKeys = true
        if (!isSqlError(error)) lostWith = new TransactionStreamLostError(error)
        throw error
      }
    }

    const rollbackQuietly = () =>
      client.execute("ROLLBACK").then(
        () => undefined,
        () => {
          needsForeignKeys = true
        }
      )

    const finish = async (sql: "COMMIT" | "ROLLBACK") => {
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
        } catch (error) {
          needsForeignKeys = true
          await rollbackQuietly()
          throw error
        }
      } finally {
        release()
      }
    }

    return {
      execute: (statement) => inTransaction(statement),
      batch: async (statements) => {
        const results: ResultSet[] = []
        for (const statement of statements) {
          results.push(await inTransaction(statement))
        }
        return results
      },
      executeMultiple: async (sql) => {
        await inTransaction(sql)
      },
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

  await withLock(() => withForeignKeys(async () => undefined))

  return {
    execute: (statement: InStatement, args?: InArgs) =>
      withLock(() => withForeignKeys(() => runStatement(client, statement, args))),
    batch: (statements, mode) =>
      withLock(() => withForeignKeys(() => client.batch(statements, mode))),
    migrate,
    transaction,
    close: () => client.close(),
  }
}

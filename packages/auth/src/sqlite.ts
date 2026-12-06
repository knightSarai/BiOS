import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import { DatabaseError } from "@tursodatabase/serverless"
import {
  LibsqlError,
  type Client,
  type InArgs,
  type InStatement,
  type InValue,
  type ResultSet,
  type Row,
  type Transaction,
  type TransactionMode,
} from "@tursodatabase/serverless/compat"

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url))

export const resolveDataPath = (path: string) =>
  isAbsolute(path) ? path : resolve(REPO_ROOT, path)

export const resolveAppDatabasePath = () => {
  if (process.env.AUTH_DATABASE_PATH) {
    throw new Error(
      "AUTH_DATABASE_PATH is no longer supported; auth and settings share APP_DATABASE_PATH (default: data/app.db). Remove AUTH_DATABASE_PATH from your environment."
    )
  }
  return process.env.APP_DATABASE_PATH ?? "data/app.db"
}

export const openSqlite = (path: string) => {
  const file = resolveDataPath(path)
  mkdirSync(dirname(file), { recursive: true })

  const sqlite = new Database(file)
  sqlite.pragma("journal_mode = WAL")
  sqlite.pragma("foreign_keys = ON")
  sqlite.pragma("busy_timeout = 5000")
  return sqlite
}

export type LibsqlClient = Pick<
  Client,
  "execute" | "batch" | "migrate" | "transaction" | "close"
>

type BindValue = null | string | number | bigint | Buffer

const toBindValue = (value: InValue | undefined): BindValue => {
  if (value === undefined || value === null) return null
  if (typeof value === "boolean") return value ? 1 : 0
  if (value instanceof Date) return value.getTime()
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (value instanceof Uint8Array) return Buffer.from(value)
  return value
}

const toBindArgs = (
  args: InArgs | undefined
): BindValue[] | [Record<string, BindValue>] => {
  if (args === undefined) return []
  if (Array.isArray(args)) return args.map(toBindValue)
  return [
    Object.fromEntries(
      Object.entries(args).map(([key, value]) => [
        key.replace(/^[:@$]/, ""),
        toBindValue(value),
      ])
    ),
  ]
}

// Positional Drizzle builders slice the indexed values (`Array.prototype.slice.call(row)`),
// while raw `db.all(sql...)` in packages/server returns the row object itself, so named keys
// stay enumerable to match `@tursodatabase/serverless` rows and indexes stay hidden.
const toRow = (columns: string[], values: unknown[]): Row => {
  const descriptors: PropertyDescriptorMap = {
    length: { value: values.length, enumerable: false },
  }
  values.forEach((value, index) => {
    descriptors[index] = { value, enumerable: false }
  })
  columns.forEach((column, index) => {
    if (column in descriptors) return
    descriptors[column] = { value: values[index], enumerable: true }
  })
  return Object.defineProperties({}, descriptors) as Row
}

const resultSet = (
  columns: string[],
  rows: Row[],
  rowsAffected: number,
  lastInsertRowid: bigint | undefined
): ResultSet => ({
  columns,
  columnTypes: columns.map(() => ""),
  rows,
  rowsAffected,
  lastInsertRowid,
  toJSON: () => ({
    columns,
    rows: rows.map((row) => Array.prototype.slice.call(row)),
    rowsAffected,
    lastInsertRowid: lastInsertRowid?.toString(),
  }),
})

const normalizeStatement = (
  statement: InStatement,
  args?: InArgs
): { sql: string; args: InArgs | undefined } =>
  typeof statement === "string"
    ? { sql: statement, args }
    : { sql: statement.sql, args: statement.args }

const isMultiOrEmptyStatement = (error: unknown) =>
  error instanceof RangeError &&
  /more than one statement|no statements/.test(error.message)

const runStatement = (
  sqlite: Database.Database,
  statement: InStatement,
  rawArgs?: InArgs
): ResultSet => {
  const { sql, args } = normalizeStatement(statement, rawArgs)
  const bindArgs = toBindArgs(args)

  let prepared: Database.Statement
  try {
    prepared = sqlite.prepare(sql)
  } catch (error) {
    if (bindArgs.length === 0 && isMultiOrEmptyStatement(error)) {
      sqlite.exec(sql)
      return resultSet([], [], 0, undefined)
    }
    throw error
  }

  if (prepared.reader) {
    const columns = prepared.columns().map((column) => column.name)
    const rows = prepared
      .raw(true)
      .all(...bindArgs) as unknown[][]
    const rowsAffected = prepared.readonly
      ? 0
      : Number(sqlite.prepare("SELECT changes()").pluck().get())
    return resultSet(
      columns,
      rows.map((values) => toRow(columns, values)),
      rowsAffected,
      undefined
    )
  }

  const info = prepared.run(...bindArgs)
  return resultSet([], [], info.changes, BigInt(info.lastInsertRowid))
}

export const beginFor = (mode: TransactionMode | undefined) =>
  mode === "read" || mode === "deferred" ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE"

const runAtomically = (
  sqlite: Database.Database,
  statements: InStatement[]
): ResultSet[] => {
  if (statements.length === 0) return []
  sqlite.exec("BEGIN IMMEDIATE")
  try {
    const results = statements.map((statement) =>
      runStatement(sqlite, statement)
    )
    sqlite.exec("COMMIT")
    return results
  } catch (error) {
    if (sqlite.inTransaction) sqlite.exec("ROLLBACK")
    throw error
  }
}

export const createLock = () => {
  let tail: Promise<void> = Promise.resolve()
  return () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld
    })
    const ready = tail.then(() => release)
    tail = tail.then(() => held)
    return ready
  }
}

type TransactionScope = {
  connections: Set<object>
  parent: TransactionScope | undefined
}

const transactionScope = new AsyncLocalStorage<TransactionScope>()

const ownsConnection = (connection: object) => {
  for (
    let scope = transactionScope.getStore();
    scope;
    scope = scope.parent
  ) {
    if (scope.connections.has(connection)) return true
  }
  return false
}

// Drizzle awaits `client.transaction()` and then runs the callback in its own async context,
// so only a scope opened around `db.transaction` reaches both the client and the callback.
export const scopeTransactions = <
  TDb extends { transaction: (...args: never[]) => unknown },
>(
  db: TDb
): TDb => {
  const transaction = db.transaction.bind(db) as (...args: unknown[]) => unknown
  const scoped = (...args: unknown[]) =>
    transactionScope.run(
      { connections: new Set(), parent: transactionScope.getStore() },
      () => transaction(...args)
    )
  return Object.assign(db, { transaction: scoped as TDb["transaction"] })
}

// A call from inside a transaction's own callback would queue behind that transaction forever,
// so it fails instead.
export const createTransactionGuard = () => {
  const connection = {}

  const assertOutsideOwnTransaction = () => {
    if (ownsConnection(connection)) {
      throw new Error(
        "Cannot use the outer database client inside an active transaction; use the transaction handle instead"
      )
    }
  }

  const enter = () => {
    const scope = transactionScope.getStore()
    scope?.connections.add(connection)
    return () => {
      scope?.connections.delete(connection)
    }
  }

  return { assertOutsideOwnTransaction, enter }
}

export type TransactionGuard = ReturnType<typeof createTransactionGuard>

// One better-sqlite3 connection has one transaction at a time, so every call queues behind
// an open interactive transaction instead of silently joining it.
const createGuardedBetterSqliteClient = (
  sqlite: Database.Database
): { client: LibsqlClient; guard: TransactionGuard } => {
  const acquire = createLock()
  const guard = createTransactionGuard()
  const { assertOutsideOwnTransaction } = guard

  const withLock = async <T>(fn: () => T): Promise<T> => {
    assertOutsideOwnTransaction()
    const release = await acquire()
    try {
      return fn()
    } finally {
      release()
    }
  }

  const execute = (statement: InStatement, args?: InArgs) =>
    withLock(() => runStatement(sqlite, statement, args))

  const batch = (statements: InStatement[]) =>
    withLock(() => runAtomically(sqlite, statements))

  // SQLite ignores `PRAGMA foreign_keys` inside a transaction, so table rebuilds in a
  // migration need it switched off around the batch, as the libSQL client does.
  const migrate = (statements: InStatement[]) =>
    withLock(() => {
      const foreignKeys = Number(sqlite.pragma("foreign_keys", { simple: true }))
      sqlite.pragma("foreign_keys = OFF")
      try {
        return runAtomically(sqlite, statements)
      } finally {
        sqlite.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`)
      }
    })

  const transaction = async (mode?: TransactionMode): Promise<Transaction> => {
    assertOutsideOwnTransaction()
    const release = await acquire()
    try {
      sqlite.exec(beginFor(mode))
    } catch (error) {
      release()
      throw error
    }
    const leave = guard.enter()

    let closed = false
    // A failed COMMIT (e.g. a deferred foreign key) leaves the transaction open, and Drizzle's
    // follow-up rollback is a no-op once closed, so roll back here before releasing the lock.
    // A connection that cannot even roll back is closed rather than handed on mid-transaction.
    const finish = (sql: "COMMIT" | "ROLLBACK") => {
      if (closed) return
      closed = true
      leave()
      try {
        if (sqlite.inTransaction) sqlite.exec(sql)
      } catch (error) {
        if (sqlite.inTransaction) {
          if (sql === "COMMIT") {
            try {
              sqlite.exec("ROLLBACK")
            } catch {
              sqlite.close()
            }
          } else {
            sqlite.close()
          }
        }
        throw error
      } finally {
        release()
      }
    }
    const assertOpen = () => {
      if (closed) throw new Error("The transaction is closed")
    }

    return {
      execute: async (statement) => {
        assertOpen()
        return runStatement(sqlite, statement)
      },
      batch: async (statements) => {
        assertOpen()
        return statements.map((statement) => runStatement(sqlite, statement))
      },
      executeMultiple: async (sql) => {
        assertOpen()
        sqlite.exec(sql)
      },
      commit: async () => finish("COMMIT"),
      rollback: async () => finish("ROLLBACK"),
      close: () => finish("ROLLBACK"),
      get closed() {
        return closed
      },
    }
  }

  return {
    client: {
      execute,
      batch,
      migrate,
      transaction,
      close: () => {
        sqlite.close()
      },
    },
    guard,
  }
}

export const createBetterSqliteLibsqlClient = (
  sqlite: Database.Database
): LibsqlClient => createGuardedBetterSqliteClient(sqlite).client

type PoolEntry = {
  file: string
  sqlite: Database.Database
  client: LibsqlClient
  guard: TransactionGuard
  refs: number
}

const localPool = new Map<string, PoolEntry>()

const retainLocal = (file: string): PoolEntry => {
  const existing = localPool.get(file)
  if (existing?.sqlite.open) {
    existing.refs += 1
    return existing
  }
  const sqlite = openSqlite(file)
  const entry = {
    file,
    sqlite,
    ...createGuardedBetterSqliteClient(sqlite),
    refs: 1,
  }
  localPool.set(file, entry)
  return entry
}

const releaseLocal = (entry: PoolEntry) => {
  entry.refs -= 1
  if (entry.refs > 0) return
  if (localPool.get(entry.file) === entry) localPool.delete(entry.file)
  if (entry.sqlite.open) entry.client.close()
}

// A cold handle joining a pending open from inside a transaction on the same file would wait on
// a migration that queues behind that very transaction, so this runs before any such join.
export const assertNotInLocalTransaction = (path: string) => {
  localPool.get(resolveDataPath(path))?.guard.assertOutsideOwnTransaction()
}

// Auth and settings share one file, and two better-sqlite3 connections to it would block the
// event loop for busy_timeout whenever one holds a write transaction. Every in-process handle
// for a path shares one connection and its lock; a connection closed underneath (a rollback
// that failed) is replaced on the next call.
export const acquireLocalLibsqlClient = (path: string): LibsqlClient => {
  const file = resolveDataPath(path)
  let entry: PoolEntry | null = retainLocal(file)

  const live = () => {
    if (!entry) throw new Error("The database client is closed")
    if (!entry.sqlite.open) {
      releaseLocal(entry)
      entry = retainLocal(file)
    }
    return entry.client
  }

  return {
    execute: async (statement: InStatement, args?: InArgs) => {
      const client = live()
      return typeof statement === "string"
        ? client.execute(statement, args)
        : client.execute(statement)
    },
    batch: async (statements, mode) => live().batch(statements, mode),
    migrate: async (statements) => live().migrate(statements),
    transaction: async (mode) => live().transaction(mode),
    close: () => {
      if (!entry) return
      const released = entry
      entry = null
      releaseLocal(released)
    },
  }
}

const UNIQUE_CODES = new Set([
  "SQLITE_CONSTRAINT_UNIQUE",
  "SQLITE_CONSTRAINT_PRIMARYKEY",
])
const FOREIGN_KEY_CODES = new Set(["SQLITE_CONSTRAINT_FOREIGNKEY"])
const UNIQUE_MESSAGE = /(UNIQUE|PRIMARY KEY) constraint failed/
const FOREIGN_KEY_MESSAGE = /FOREIGN KEY constraint failed/

type DriverError = { codes: string[]; message: string }

const asDriverError = (err: unknown): DriverError | null => {
  if (err instanceof Database.SqliteError) {
    return { codes: [err.code], message: err.message }
  }
  if (err instanceof LibsqlError) {
    return {
      codes: [err.code, err.extendedCode].filter((code) => code !== undefined),
      message: err.message,
    }
  }
  if (err instanceof DatabaseError) {
    return {
      codes: err.code === undefined ? [] : [err.code],
      message: err.message,
    }
  }
  return null
}

const driverErrorsOf = (err: unknown): DriverError[] =>
  [err, err instanceof Error ? err.cause : undefined]
    .map(asDriverError)
    .filter((driverError) => driverError !== null)

const matches = (
  driverError: DriverError,
  codes: ReadonlySet<string>,
  message: RegExp
) =>
  driverError.codes.some((code) => codes.has(code)) ||
  message.test(driverError.message)

export const isUniqueViolation = (err: unknown, column?: string) =>
  driverErrorsOf(err).some(
    (driverError) =>
      matches(driverError, UNIQUE_CODES, UNIQUE_MESSAGE) &&
      (column === undefined || driverError.message.includes(column))
  )

export const isForeignKeyViolation = (err: unknown) =>
  driverErrorsOf(err).some((driverError) =>
    matches(driverError, FOREIGN_KEY_CODES, FOREIGN_KEY_MESSAGE)
  )

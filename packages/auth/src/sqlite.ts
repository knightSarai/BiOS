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

export const resolveAppDatabasePath = () =>
  process.env.APP_DATABASE_PATH ??
  process.env.AUTH_DATABASE_PATH ??
  "data/app.db"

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

// Drizzle reads rows both positionally (`Array.prototype.slice.call(row)`) and by column
// name (`Object.keys`), so indexes stay non-enumerable like libSQL's own rows.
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

const beginFor = (mode: TransactionMode | undefined) =>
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

const createLock = () => {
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

// One better-sqlite3 connection has one transaction at a time, so every call queues behind
// an open interactive transaction instead of silently joining it.
export const createBetterSqliteLibsqlClient = (
  sqlite: Database.Database
): LibsqlClient => {
  const acquire = createLock()

  const withLock = async <T>(fn: () => T): Promise<T> => {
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
    const release = await acquire()
    try {
      sqlite.exec(beginFor(mode))
    } catch (error) {
      release()
      throw error
    }

    let closed = false
    const finish = (sql: "COMMIT" | "ROLLBACK") => {
      if (closed) return
      closed = true
      try {
        if (sqlite.inTransaction) sqlite.exec(sql)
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
    execute,
    batch,
    migrate,
    transaction,
    close: () => {
      sqlite.close()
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

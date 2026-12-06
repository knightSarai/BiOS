import Database from "better-sqlite3"
import { eq } from "drizzle-orm"
import { DatabaseError } from "@tursodatabase/serverless"
import { LibsqlError } from "@tursodatabase/serverless/compat"
import { afterEach, describe, expect, it } from "vitest"
import {
  createBetterSqliteLibsqlClient,
  isForeignKeyViolation,
  isUniqueViolation,
  type LibsqlClient,
} from "../sqlite"
import { AUTH_MIGRATIONS_TABLE, constructAuthDb, migrateAuthClient } from "./libsql"
import { accounts, users } from "./schema"

const opened: LibsqlClient[] = []

const newClient = () => {
  const sqlite = new Database(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const client = createBetterSqliteLibsqlClient(sqlite)
  opened.push(client)
  return { sqlite, client }
}

afterEach(() => {
  for (const client of opened.splice(0)) client.close()
})

const newUser = (id: string) => ({
  id,
  name: id,
  email: `${id}@example.test`,
})

describe("createBetterSqliteLibsqlClient", () => {
  it("returns rows readable by index, by column name and with a length", async () => {
    const { client } = newClient()

    const { rows, columns } = await client.execute({
      sql: "select ? as a, ? as b",
      args: [1, "two"],
    })

    expect(columns).toEqual(["a", "b"])
    const row = rows[0]
    if (!row) throw new Error("expected a row")
    expect(row[0]).toBe(1)
    expect(row.b).toBe("two")
    expect(row.length).toBe(2)
    expect(Array.prototype.slice.call(row)).toEqual([1, "two"])
    expect(Object.keys(row)).toEqual(["a", "b"])
  })

  it("binds booleans, dates and undefined like the libSQL client", async () => {
    const { client } = newClient()
    const date = new Date(1_700_000_000_000)

    const { rows } = await client.execute({
      sql: "select ? as t, ? as f, ? as d, ? as n",
      args: [true, false, date, undefined as unknown as null],
    })

    expect({ ...rows[0] }).toEqual({ t: 1, f: 0, d: date.getTime(), n: null })
  })

  it("accepts a plain SQL string with positional args", async () => {
    const { client } = newClient()

    const { rows } = await client.execute("select ? + ? as total", [2, 3])

    expect(rows[0]?.total).toBe(5)
  })

  it("reports affected rows and the last insert rowid for writes", async () => {
    const { client } = newClient()
    await client.execute("create table t (id integer primary key, v text)")

    const inserted = await client.execute({
      sql: "insert into t (v) values (?), (?)",
      args: ["a", "b"],
    })
    const updated = await client.execute("update t set v = 'c'")
    const returned = await client.execute(
      "update t set v = 'd' where id = 1 returning id"
    )

    expect(inserted.rowsAffected).toBe(2)
    expect(inserted.lastInsertRowid).toBe(2n)
    expect(updated.rowsAffected).toBe(2)
    expect(returned.rowsAffected).toBe(1)
    expect(returned.rows.map((row) => row.id)).toEqual([1])
  })

  it("runs a batch atomically and rolls every statement back on failure", async () => {
    const { client } = newClient()
    await client.execute("create table t (id integer primary key)")

    await expect(
      client.batch([
        "insert into t (id) values (1)",
        "insert into t (id) values (1)",
      ])
    ).rejects.toThrow()
    const results = await client.batch([
      "insert into t (id) values (2)",
      "select count(*) as n from t",
    ])

    expect(results[1]?.rows[0]?.n).toBe(1)
    expect(await client.batch([])).toEqual([])
  })

  it("migrates multi-statement and empty scripts", async () => {
    const { client } = newClient()

    await client.migrate([
      "create table a (id integer primary key); create table b (id integer primary key);",
      "-- nothing to run",
    ])
    const { rows } = await client.execute(
      "select name from sqlite_master where type = 'table' order by name"
    )

    expect(rows.map((row) => row.name)).toEqual(["a", "b"])
  })

  it("restores foreign keys after a migration", async () => {
    const { client, sqlite } = newClient()

    await client.migrate(["create table a (id integer primary key)"])

    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1)
  })

  it("serializes concurrent transactions on the one connection", async () => {
    const { client } = newClient()
    await client.execute("create table t (id integer primary key, v text)")

    const write = async (id: number) => {
      const tx = await client.transaction("write")
      await tx.execute({ sql: "insert into t (id, v) values (?, 'x')", args: [id] })
      await new Promise((resolve) => setTimeout(resolve, 5))
      await tx.commit()
    }
    await Promise.all([write(1), write(2), write(3)])

    const { rows } = await client.execute("select count(*) as n from t")
    expect(rows[0]?.n).toBe(3)
  })

  it("keeps plain statements out of an open transaction", async () => {
    const { client } = newClient()
    await client.execute("create table t (id integer primary key)")

    const tx = await client.transaction()
    await tx.execute("insert into t (id) values (1)")
    const outside = client.execute("insert into t (id) values (2)")
    await tx.rollback()
    await outside

    const { rows } = await client.execute("select id from t")
    expect(rows.map((row) => row.id)).toEqual([2])
    expect(tx.closed).toBe(true)
    await expect(tx.execute("select 1")).rejects.toThrow("closed")
  })

  it("releases the connection when a transaction is closed without commit", async () => {
    const { client } = newClient()
    await client.execute("create table t (id integer primary key)")

    const tx = await client.transaction()
    await tx.execute("insert into t (id) values (1)")
    tx.close()

    const { rows } = await client.execute("select count(*) as n from t")
    expect(rows[0]?.n).toBe(0)
  })

  it("backs drizzle 0.45 queries, async transactions and migrations", async () => {
    const { client } = newClient()
    await migrateAuthClient(client)
    await migrateAuthClient(client)
    const db = constructAuthDb(client)

    await db.insert(users).values(newUser("u1"))
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(users).values(newUser("u2"))
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")
    await db.transaction(async (tx) => {
      await tx.update(users).set({ emailVerified: true }).where(eq(users.id, "u1"))
    })

    const rows = await db.select().from(users)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: "u1",
      emailVerified: true,
      createdAt: expect.any(Date),
    })
    const applied = await client.execute(
      `select count(*) as n from ${AUTH_MIGRATIONS_TABLE}`
    )
    expect(applied.rows[0]?.n).toBe(1)
  })
})

describe("constraint violation helpers", () => {
  const violations = async () => {
    const { client } = newClient()
    await migrateAuthClient(client)
    const db = constructAuthDb(client)
    await db.insert(users).values(newUser("u1"))
    const unique = await db
      .insert(users)
      .values({ ...newUser("u2"), email: "u1@example.test" })
      .catch((error: unknown) => error)
    const primaryKey = await db
      .insert(users)
      .values({ ...newUser("u1"), email: "other@example.test" })
      .catch((error: unknown) => error)
    const foreignKey = await db
      .insert(accounts)
      .values({
        id: "a1",
        accountId: "a1",
        providerId: "credential",
        userId: "missing",
      })
      .catch((error: unknown) => error)
    return { unique, primaryKey, foreignKey }
  }

  it("recognizes better-sqlite3 errors wrapped by drizzle", async () => {
    const { unique, primaryKey, foreignKey } = await violations()

    expect(isUniqueViolation(unique)).toBe(true)
    expect(isUniqueViolation(unique, "users.email")).toBe(true)
    expect(isUniqueViolation(unique, "users.name")).toBe(false)
    expect(isUniqueViolation(primaryKey)).toBe(true)
    expect(isForeignKeyViolation(foreignKey)).toBe(true)
    expect(isForeignKeyViolation(unique)).toBe(false)
    expect(isUniqueViolation(foreignKey)).toBe(false)
  })

  it("recognizes @tursodatabase/serverless errors directly and as a cause", () => {
    const unique = new DatabaseError(
      "SQLite error: UNIQUE constraint failed: users.email",
      "SQLITE_CONSTRAINT"
    )
    const primaryKey = new DatabaseError(
      "SQLite error: PRIMARY KEY constraint failed: users.id",
      "SQLITE_CONSTRAINT"
    )
    const foreignKey = new DatabaseError(
      "SQLite error: FOREIGN KEY constraint failed",
      "SQLITE_CONSTRAINT"
    )

    expect(isUniqueViolation(unique, "users.email")).toBe(true)
    expect(isUniqueViolation(new Error("query failed", { cause: unique }))).toBe(true)
    expect(isUniqueViolation(primaryKey)).toBe(true)
    expect(isForeignKeyViolation(new Error("query failed", { cause: foreignKey }))).toBe(
      true
    )
    expect(isForeignKeyViolation(unique)).toBe(false)
  })

  it("recognizes libSQL compat errors by extended code", () => {
    const unique = new LibsqlError(
      "constraint failed",
      "SQLITE_CONSTRAINT",
      "SQLITE_CONSTRAINT_UNIQUE"
    )
    const foreignKey = new LibsqlError(
      "constraint failed",
      "SQLITE_CONSTRAINT",
      "SQLITE_CONSTRAINT_FOREIGNKEY"
    )

    expect(isUniqueViolation(unique)).toBe(true)
    expect(isForeignKeyViolation(foreignKey)).toBe(true)
    expect(isUniqueViolation(foreignKey)).toBe(false)
  })

  it("ignores unrelated errors", () => {
    expect(isUniqueViolation(new Error("UNIQUE constraint failed"))).toBe(false)
    expect(isForeignKeyViolation("FOREIGN KEY constraint failed")).toBe(false)
    expect(isUniqueViolation(new DatabaseError("timeout", "TIMEOUT"))).toBe(false)
  })
})

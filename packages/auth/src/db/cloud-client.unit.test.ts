import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { createBetterSqliteLibsqlClient, type LibsqlClient } from "../sqlite"
import { enforceForeignKeys } from "./cloud-client"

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

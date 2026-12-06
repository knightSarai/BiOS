import type { InArgs, InStatement } from "@tursodatabase/serverless/compat"
import type { LibsqlClient } from "../sqlite"

const readForeignKeys = async (client: LibsqlClient) => {
  const { rows } = await client.execute("PRAGMA foreign_keys")
  return Number(rows[0]?.[0] ?? 0) === 1
}

// Local SQLite opens with foreign keys on; Cloud must match, or cascades and orphan checks
// silently differ. Migrations switch them off so a table rebuild (DROP TABLE users) never
// cascade-deletes child rows, then restore whatever was set before.
export const enforceForeignKeys = async (
  client: LibsqlClient
): Promise<LibsqlClient> => {
  await client.execute("PRAGMA foreign_keys = ON")

  const migrate: LibsqlClient["migrate"] = async (statements) => {
    const previous = await readForeignKeys(client)
    const restore = () =>
      client.execute(`PRAGMA foreign_keys = ${previous ? "ON" : "OFF"}`)
    await client.execute("PRAGMA foreign_keys = OFF")
    let results: Awaited<ReturnType<LibsqlClient["migrate"]>>
    try {
      results = await client.migrate(statements)
    } catch (error) {
      await restore().catch(() => undefined)
      throw error
    }
    await restore()
    return results
  }

  return {
    execute: (statement: InStatement, args?: InArgs) =>
      typeof statement === "string"
        ? client.execute(statement, args)
        : client.execute(statement),
    batch: (statements, mode) => client.batch(statements, mode),
    migrate,
    transaction: (mode) => client.transaction(mode),
    close: () => client.close(),
  }
}

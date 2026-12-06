import { AsyncLocalStorage } from "node:async_hooks"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "@tursodatabase/database"
import { drizzle } from "drizzle-orm/tursodatabase/database"
import { migrate } from "drizzle-orm/tursodatabase/migrator"
import { ensureSchemaVersion } from "../db/schema-version"
import { createWithTransaction } from "../db/transaction"
import type { DataDb } from "../db/types"
import { migrationsFolder } from "../migrations-folder"

export const tempDbPath = (name = "data.db") =>
  join(mkdtempSync(join(tmpdir(), "knight-os-data-")), name)

export const openMigratedDb = async (path = tempDbPath()) => {
  const client = await connect(path, { timeout: 5000 })
  const db = drizzle({ client })
  await migrate(db, { migrationsFolder })
  await ensureSchemaVersion(db)

  return {
    path,
    client,
    db,
    withTransaction: createWithTransaction(
      db,
      new AsyncLocalStorage<ReadonlySet<DataDb>>()
    ),
    close: () => client.close(),
  }
}

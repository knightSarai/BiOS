import { resolveAppDatabasePath } from "../sqlite"
import { closeAuthDb, db } from "./index"
import { migrateAuthDb } from "./migrate"
import { resolveTursoEnvConfig } from "./turso-platform"

if (resolveTursoEnvConfig()) {
  try {
    await db.$client.execute("select 1")
  } finally {
    await closeAuthDb()
  }
} else {
  await migrateAuthDb(resolveAppDatabasePath())
}

import { resolveAppDatabasePath } from "@knight-os/auth/sqlite"
import { resolveTursoEnvConfig } from "@knight-os/auth/turso"
import { closeAppDb, connectLocalAppDb, getAppDb } from "./connection"

if (resolveTursoEnvConfig()) {
  try {
    await getAppDb()
  } finally {
    await closeAppDb()
  }
} else {
  const connection = await connectLocalAppDb(resolveAppDatabasePath())
  await connection.close()
}

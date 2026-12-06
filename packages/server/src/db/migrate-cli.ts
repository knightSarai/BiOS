import { resolveAppDatabasePath } from "@knight-os/auth/sqlite"
import { connectLocalAppDb } from "./connection"

const connection = await connectLocalAppDb(resolveAppDatabasePath())
await connection.close()

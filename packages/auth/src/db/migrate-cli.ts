import { resolveAppDatabasePath } from "../sqlite"
import { migrateAuthDb } from "./migrate"

await migrateAuthDb(resolveAppDatabasePath())

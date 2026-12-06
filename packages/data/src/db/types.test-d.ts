import type { EmptyRelations } from "drizzle-orm"
import type { Database } from "@tursodatabase/database"
import type { drizzle } from "drizzle-orm/tursodatabase/database"
import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy"
import type { DataDb, DataTx } from "./types"

type LocalTursoDb = ReturnType<typeof drizzle<EmptyRelations, Database>>

export const localTursoIsDataDb: LocalTursoDb extends DataDb ? true : never = true
export const sqliteProxyIsDataDb: SqliteRemoteDatabase extends DataDb ? true : never = true
export const transactionIsDataDb: DataTx extends DataDb ? true : never = true

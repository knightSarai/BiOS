import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"

export type DataDb = SQLiteAsyncDatabase<"async", unknown>
export type DataTx = Parameters<Parameters<DataDb["transaction"]>[0]>[0]

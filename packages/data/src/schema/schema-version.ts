import { integer, sqliteTable } from "drizzle-orm/sqlite-core"
import { utcTimestamp } from "./helpers"

export const schemaVersion = sqliteTable("schema_version", {
  version: integer("version").primaryKey().notNull(),
  updatedAt: utcTimestamp("updated_at").notNull(),
})

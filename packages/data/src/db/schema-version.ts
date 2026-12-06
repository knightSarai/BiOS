import { now, parseUtc } from "@knight-os/core/datetime"
import { CURRENT_SCHEMA_VERSION } from "../schema/helpers"
import { schemaVersion } from "../schema/schema-version"
import type { DataDb } from "./types"

export const ensureSchemaVersion = async (db: DataDb) => {
  await db
    .insert(schemaVersion)
    .values({ version: CURRENT_SCHEMA_VERSION, updatedAt: parseUtc(now()) })
    .onConflictDoNothing()
}

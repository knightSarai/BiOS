import { text } from "drizzle-orm/sqlite-core"
import type { UtcDatetime } from "@knight-os/core/datetime"
export { uuidV7 } from "../domain/id"

export const CURRENT_SCHEMA_VERSION = 1

export const utcTimestamp = (name: string) => text(name).$type<UtcDatetime>()

export const DELETION_KINDS = [
  "area",
  "goal",
  "activity_type",
  "activity_field",
  "activity",
  "document",
  "folder",
  "file",
] as const

export type DeletionKind = (typeof DELETION_KINDS)[number]

export const deletionKey = (kind: DeletionKind, id: string) => `${kind}:${id}`

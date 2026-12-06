import { z } from "zod"
import { secondsBetween, type UtcDatetime } from "@knight-os/core/datetime"

export const FILE_OWNER_KINDS = ["activity", "document", "goal", "area"] as const

export const fileOwnerKindSchema = z.enum(FILE_OWNER_KINDS)

export type FileOwnerKind = (typeof FILE_OWNER_KINDS)[number]
export type FileOwnerKey = `${FileOwnerKind}:${string}`
export type FileOwner = { kind: FileOwnerKind; id: string }

export const fileOwnerSchema = z.object({ kind: fileOwnerKindSchema, id: z.string().min(1) })

export const fileOwnerKeyOf = (owner: FileOwner): FileOwnerKey => `${owner.kind}:${owner.id}`

const isFileOwnerKind = (value: string): value is FileOwnerKind =>
  FILE_OWNER_KINDS.some((kind) => kind === value)

export const parseFileOwnerKey = (key: string): FileOwner | null => {
  const separator = key.indexOf(":")
  if (separator < 0) return null
  const kind = key.slice(0, separator)
  const id = key.slice(separator + 1)
  if (!isFileOwnerKind(kind) || !id) return null
  return { kind, id }
}

export const fileOwnerKeySchema = z.custom<FileOwnerKey>(
  (value) => typeof value === "string" && parseFileOwnerKey(value) !== null,
  { message: "Not a file owner key" }
)

// A purging row is claimed by GC for deletion: every read and write treats it as gone.
export const FILE_STATUSES = ["pending", "ready", "purging"] as const

export type FileStatus = (typeof FILE_STATUSES)[number]

// How long a presigned upload URL lives; prepare refreshes updatedAt each time it hands one out.
export const UPLOAD_URL_TTL_SECONDS = 15 * 60

// A pending row no prepare has touched for a whole URL lifetime belongs to an upload that stalled,
// so watchers stop waiting on it.
export const isStalledPendingFile = (
  file: { status: FileStatus; updatedAt: UtcDatetime },
  current: UtcDatetime
) => file.status === "pending" && secondsBetween(file.updatedAt, current) > UPLOAD_URL_TTL_SECONDS

export type FileRefSourceKey = `${"document" | "activity"}:${string}`

// The stateless files server derives this key from the file URL alone, so it must stay this shape.
export const fileStorageKey = (workspaceId: string, fileId: string) =>
  `ws-${workspaceId}/${fileId}`

const STORAGE_KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/
const RESERVED_STORAGE_KEY_SUFFIXES = [".meta.json", ".upload"] as const

// Workspace admins can write their database directly, so a row's key is checked before it is trusted.
export const isWorkspaceStorageKey = (workspaceId: string, storageKey: string) => {
  const prefix = `ws-${workspaceId}/`
  if (!storageKey.startsWith(prefix)) return false
  const segment = storageKey.slice(prefix.length)
  return (
    STORAGE_KEY_SEGMENT.test(segment) &&
    !segment.includes("..") &&
    !RESERVED_STORAGE_KEY_SUFFIXES.some((suffix) => segment.endsWith(suffix))
  )
}

export const fileLinkId = (fileId: string, ownerKey: FileOwnerKey) => `${fileId}|${ownerKey}`

export const fileRefId = (sourceKey: FileRefSourceKey, fileId: string) =>
  `${sourceKey}>${fileId}`

const MAX_FILENAME_LENGTH = 200
const MAX_EXTENSION_LENGTH = 16
const FALLBACK_FILENAME = "file"

// Lengths count code points, so a cut never splits a surrogate pair.
const codePoints = (value: string) => Array.from(value)

const capFilename = (name: string) => {
  const characters = codePoints(name)
  if (characters.length <= MAX_FILENAME_LENGTH) return name
  const dot = name.lastIndexOf(".")
  const extension = dot > 0 ? codePoints(name.slice(dot)) : []
  if (extension.length < 2 || extension.length > MAX_EXTENSION_LENGTH) {
    return characters.slice(0, MAX_FILENAME_LENGTH).join("").trimEnd()
  }
  const stem = characters.slice(0, characters.length - extension.length)
  return (
    stem.slice(0, MAX_FILENAME_LENGTH - extension.length).join("").trimEnd() + extension.join("")
  )
}

// Format characters include bidi overrides, which can make "gpj.exe" read as "exe.jpg".
export const sanitizeFilename = (raw: string) => {
  const cleaned = raw
    .toWellFormed()
    .replace(/[/\\]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/^[\s.]+/, "")
    .trim()
  const capped = capFilename(cleaned)
  return capped || FALLBACK_FILENAME
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const isValidUuid = (value: string) => UUID_PATTERN.test(value)

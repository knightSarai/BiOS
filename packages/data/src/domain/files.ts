import { z } from "zod"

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

export const FILE_STATUSES = ["pending", "ready"] as const

export type FileStatus = (typeof FILE_STATUSES)[number]

export type FileRefSourceKey = `${"document" | "activity"}:${string}`

export const fileStorageKey = (workspaceId: string, fileId: string) =>
  `ws-${workspaceId}/${fileId}`

export const fileLinkId = (fileId: string, ownerKey: FileOwnerKey) => `${fileId}|${ownerKey}`

export const fileRefId = (sourceKey: FileRefSourceKey, fileId: string) =>
  `${sourceKey}>${fileId}`

const MAX_FILENAME_LENGTH = 200
const MAX_EXTENSION_LENGTH = 16
const FALLBACK_FILENAME = "file"

const capFilename = (name: string) => {
  if (name.length <= MAX_FILENAME_LENGTH) return name
  const dot = name.lastIndexOf(".")
  const extension = dot > 0 ? name.slice(dot) : ""
  if (extension.length < 2 || extension.length > MAX_EXTENSION_LENGTH) {
    return name.slice(0, MAX_FILENAME_LENGTH).trimEnd()
  }
  return name.slice(0, MAX_FILENAME_LENGTH - extension.length).trimEnd() + extension
}

export const sanitizeFilename = (raw: string) => {
  const cleaned = raw
    .replace(/[/\\]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/^[\s.]+/, "")
    .trim()
  const capped = capFilename(cleaned)
  return capped || FALLBACK_FILENAME
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const isValidUuid = (value: string) => UUID_PATTERN.test(value)

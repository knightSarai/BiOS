import { z } from "zod"

export const OWNER_KINDS = ["area", "activity", "goal"] as const

export const ownerKindSchema = z.enum(OWNER_KINDS)

export type OwnerKind = (typeof OWNER_KINDS)[number]
export type OwnerKey = `${OwnerKind}:${string}`
export type Owner = { kind: OwnerKind; id: string }

export const ownerSchema = z.object({ kind: ownerKindSchema, id: z.string().min(1) })

export const ownerKeyOf = (owner: Owner): OwnerKey => `${owner.kind}:${owner.id}`

const isOwnerKind = (value: string): value is OwnerKind =>
  OWNER_KINDS.some((kind) => kind === value)

export const parseOwnerKey = (key: string): Owner | null => {
  const separator = key.indexOf(":")
  const kind = key.slice(0, separator)
  const id = key.slice(separator + 1)
  if (!isOwnerKind(kind) || !id) return null
  return { kind, id }
}

export const ownerKeySchema = z.custom<OwnerKey>(
  (value) => typeof value === "string" && parseOwnerKey(value) !== null,
  { message: "Not an owner key" }
)

export const activityFolderName = (activityKey: string, title: string) =>
  `${activityKey} ${title.trim() || "Untitled"}`

export const goalFolderName = (title: string) => title.trim() || "Untitled goal"

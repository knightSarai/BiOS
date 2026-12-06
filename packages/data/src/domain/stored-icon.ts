export const ICON_COLOR_NAMES = [
  "neutral",
  "slate",
  "indigo",
  "cyan",
  "green",
  "yellow",
  "orange",
  "pink",
  "red",
] as const

export type IconColor = (typeof ICON_COLOR_NAMES)[number]

export const DEFAULT_ICON_COLOR: IconColor = "neutral"

const ICON_PREFIX = "phosphor:"

// Every document stores this so the picker can show it as the current choice.
export const DEFAULT_DOCUMENT_ICON = "lucide:file"

export type StoredIcon =
  | { kind: "file" }
  | { kind: "emoji"; emoji: string }
  | { kind: "icon"; name: string; color: IconColor }

export const isIconColor = (value: string): value is IconColor =>
  ICON_COLOR_NAMES.some((name) => name === value)

// Icons share the emoji column, so anything without the prefix is an emoji.
export const parseStoredIcon = (value: string): StoredIcon => {
  if (value === DEFAULT_DOCUMENT_ICON) return { kind: "file" }
  if (!value.startsWith(ICON_PREFIX)) return { kind: "emoji", emoji: value }
  const [name = "", color = ""] = value.slice(ICON_PREFIX.length).split(":")
  return {
    kind: "icon",
    name,
    color: isIconColor(color) ? color : DEFAULT_ICON_COLOR,
  }
}

export const iconValue = (name: string, color: IconColor) => `${ICON_PREFIX}${name}:${color}`

export const hasCustomIcon = (value: string | null) =>
  value !== null && value !== DEFAULT_DOCUMENT_ICON

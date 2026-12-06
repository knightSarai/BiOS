import { z } from "zod"

export const AREA_COLORS = [
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
] as const

export type PresetColor = (typeof AREA_COLORS)[number]

export type HexColor = `#${string}`

export type AreaColor = PresetColor | HexColor

const HEX_COLOR = /^#[0-9a-f]{6}$/

export const isHexColor = (color: string): color is HexColor => HEX_COLOR.test(color)

export const colorSchema = z.union([
  z.enum(AREA_COLORS),
  z.custom<HexColor>(
    (color) => typeof color === "string" && isHexColor(color),
    "Use a hex colour, like #4f86b8."
  ),
])

// Mid tones that keep their contrast on both the light and the dark card.
export const EXTRA_COLORS = [
  { value: "#e07a5f", name: "Coral" },
  { value: "#e9a178", name: "Peach" },
  { value: "#c9a96e", name: "Sand" },
  { value: "#a3a05a", name: "Olive" },
  { value: "#8fae7c", name: "Sage" },
  { value: "#6f9e6e", name: "Moss" },
  { value: "#6aaed6", name: "Sky" },
  { value: "#4f86b8", name: "Ocean" },
  { value: "#7b7fd1", name: "Indigo" },
  { value: "#a68fd8", name: "Lavender" },
  { value: "#b9638a", name: "Berry" },
  { value: "#8a94a6", name: "Slate" },
] as const satisfies readonly { value: HexColor; name: string }[]

const presetColorNames: Record<PresetColor, string> = {
  "chart-1": "Plum",
  "chart-2": "Rose",
  "chart-3": "Blue",
  "chart-4": "Amber",
  "chart-5": "Teal",
}

// Accepts "fff", "#fff" or "#FFFFFF" and returns the lowercase six-digit form the store keeps.
export const toSixDigitHex = (text: string) => {
  const digits = text.trim().toLowerCase().replace(/^#/, "")
  return `#${digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits}`
}

export const colorName = (color: AreaColor) =>
  isHexColor(color)
    ? (EXTRA_COLORS.find((extra) => extra.value === color)?.name ??
      `Custom colour ${color}`)
    : presetColorNames[color]

export const cssColor = (color: AreaColor) =>
  isHexColor(color) ? color : `var(--${color})`

export const AREA_KEY_PATTERN = /^[A-Z]{2,5}$/

export const areaKeyFromName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^A-Za-z]/g, "")
    .slice(0, 3)
    .toUpperCase()

export const activityKey = (areaKey: string, number: number) => `${areaKey}-${number}`

export const DEFAULT_AREA_ID = "area:default"

export const DEFAULT_AREA_FALLBACK_KEY = "GEN"

export const isDefaultArea = (id: string) => id === DEFAULT_AREA_ID

export const defaultAreaKey = (workspaceName: string) => {
  const key = areaKeyFromName(workspaceName)
  return AREA_KEY_PATTERN.test(key) ? key : DEFAULT_AREA_FALLBACK_KEY
}

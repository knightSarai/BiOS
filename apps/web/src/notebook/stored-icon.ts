import { ICON_COLOR_NAMES, type IconColor } from "@knight-os/data/domain"

const ICON_COLORS: Record<
  IconColor,
  { label: string; text: string; swatch: string }
> = {
  neutral: {
    label: "Neutral",
    text: "text-foreground/75",
    swatch: "bg-foreground/60",
  },
  slate: {
    label: "Slate",
    text: "text-slate-500 dark:text-slate-400",
    swatch: "bg-slate-400",
  },
  indigo: {
    label: "Indigo",
    text: "text-indigo-500 dark:text-indigo-400",
    swatch: "bg-indigo-500",
  },
  cyan: {
    label: "Cyan",
    text: "text-cyan-600 dark:text-cyan-400",
    swatch: "bg-cyan-500",
  },
  green: {
    label: "Green",
    text: "text-emerald-600 dark:text-emerald-400",
    swatch: "bg-emerald-500",
  },
  yellow: {
    label: "Yellow",
    text: "text-amber-500 dark:text-yellow-400",
    swatch: "bg-yellow-400",
  },
  orange: {
    label: "Orange",
    text: "text-orange-500 dark:text-orange-400",
    swatch: "bg-orange-400",
  },
  pink: {
    label: "Pink",
    text: "text-pink-400 dark:text-pink-300",
    swatch: "bg-pink-300",
  },
  red: {
    label: "Red",
    text: "text-red-500 dark:text-red-400",
    swatch: "bg-red-500",
  },
}

export {
  DEFAULT_DOCUMENT_ICON,
  DEFAULT_ICON_COLOR,
  hasCustomIcon,
  iconValue,
  isIconColor,
  parseStoredIcon,
  type IconColor,
  type StoredIcon,
} from "@knight-os/data/domain"
export { ICON_COLOR_NAMES, ICON_COLORS }

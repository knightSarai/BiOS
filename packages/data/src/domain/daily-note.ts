import { formatCivilDate, formatShortMonthName, formatYear } from "@knight-os/core/datetime"
import type { WorkspaceGeneralSettings } from "@knight-os/core/schemas"

export type DailyNoteFormat = Pick<WorkspaceGeneralSettings, "dateOrder" | "dateSeparator">

// A daily note is found by its place and title only, so a moved or renamed note stops being that day's note.
export const dailyNoteLocation = (date: string, format: DailyNoteFormat) => ({
  folders: ["Journal", "Daily", formatYear(date), formatShortMonthName(date)],
  title: formatCivilDate(date, {
    order: format.dateOrder,
    separator: format.dateSeparator,
  }),
})

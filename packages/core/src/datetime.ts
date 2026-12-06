import dayjs, { type ConfigType } from "dayjs"
import utc from "dayjs/plugin/utc"
import timezone from "dayjs/plugin/timezone"
import customParseFormat from "dayjs/plugin/customParseFormat"
import isoWeek from "dayjs/plugin/isoWeek"
import type { WorkspaceGeneralSettings } from "./schemas"

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(customParseFormat)
dayjs.extend(isoWeek)

export type UtcDatetime = string & { readonly _type: "UtcDatetime" }
export type DateString = string & { readonly _type: "DateString" }

export const DATE_ORDERS = ["DMY", "MDY", "YMD"] as const
export const DATE_SEPARATORS = ["/", "-", "."] as const

export type DateOrder = (typeof DATE_ORDERS)[number]
export type DateSeparator = (typeof DATE_SEPARATORS)[number]

const DEFAULT_DATE_ORDER: DateOrder = "YMD"
const DEFAULT_DATE_SEPARATOR: DateSeparator = "-"

const STRICT_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|\+00:00)$/

export const parseUtc = (value: string | Date): UtcDatetime => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new TypeError("Invalid UtcDatetime: Invalid Date")
    }
    return value.toISOString() as UtcDatetime
  }
  if (typeof value !== "string") {
    throw new TypeError(`Invalid UtcDatetime: ${String(value)}`)
  }
  const match = STRICT_UTC_PATTERN.exec(value)
  if (!match) {
    throw new TypeError(`Invalid UtcDatetime: ${value}`)
  }
  const [, year, month, day, hour, minute, second, ms] = match
  const y = Number(year)
  const mo = Number(month)
  const d = Number(day)
  const h = Number(hour)
  const mi = Number(minute)
  const s = Number(second)
  const msN = ms ? Number(ms.padEnd(3, "0")) : 0

  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s, msN))
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    date.getUTCHours() !== h ||
    date.getUTCMinutes() !== mi ||
    date.getUTCSeconds() !== s
  ) {
    throw new TypeError(`Invalid UtcDatetime: ${value}`)
  }
  return date.toISOString() as UtcDatetime
}

const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/i

const MAX_OFFSET_MINUTES = 14 * 60

// RFC 3339 timestamps with Z or a numeric offset (+10:00, -05:00), normalised to UTC.
// Fractions beyond milliseconds are truncated.
export const parseIsoInstant = (value: string): UtcDatetime => {
  const match = ISO_INSTANT_PATTERN.exec(value.trim())
  if (!match) throw new TypeError(`Invalid ISO instant: ${value}`)
  const [, year, month, day, hour, minute, second, fraction, , sign, offsetHour, offsetMinute] =
    match
  const y = Number(year)
  const mo = Number(month)
  const d = Number(day)
  const h = Number(hour)
  const mi = Number(minute)
  const s = Number(second)
  const ms = fraction ? Number(fraction.slice(0, 3).padEnd(3, "0")) : 0
  // Date.UTC reads years 0-99 as 1900-1999; setUTCFullYear takes them as written.
  const wallClock = new Date(0)
  wallClock.setUTCFullYear(y, mo - 1, d)
  wallClock.setUTCHours(h, mi, s, ms)
  if (
    wallClock.getUTCFullYear() !== y ||
    wallClock.getUTCMonth() !== mo - 1 ||
    wallClock.getUTCDate() !== d ||
    wallClock.getUTCHours() !== h ||
    wallClock.getUTCMinutes() !== mi ||
    wallClock.getUTCSeconds() !== s
  ) {
    throw new TypeError(`Invalid ISO instant: ${value}`)
  }
  const offsetMinutes =
    sign === undefined
      ? 0
      : (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute))
  if (Number(offsetMinute ?? 0) > 59 || Math.abs(offsetMinutes) > MAX_OFFSET_MINUTES) {
    throw new TypeError(`Invalid ISO instant offset: ${value}`)
  }
  return parseUtc(
    dayjs.utc(wallClock).subtract(offsetMinutes, "minute").toDate()
  )
}

export const now = (): Date => dayjs.utc().toDate()

export const utcPlusSeconds = (seconds: number) =>
  parseUtc(dayjs.utc().add(seconds, "second").toDate())

export const fromUnixSeconds = (seconds: number) =>
  parseUtc(dayjs.unix(seconds).toDate())

// Rounded to the millisecond: a Date would truncate, landing a float sum a millisecond early.
export const addSeconds = (instant: UtcDatetime, seconds: number) =>
  parseUtc(
    dayjs.utc(instant).add(Math.round(seconds * 1000), "millisecond").toDate()
  )

export const secondsBetween = (start: UtcDatetime, end: UtcDatetime) =>
  dayjs.utc(end).diff(dayjs.utc(start), "millisecond") / 1000

const CIVIL_DATE_FORMAT = "YYYY-MM-DD"


export const isCivilDate = (value: string): boolean =>
  dayjs(value, CIVIL_DATE_FORMAT, true).isValid()

export const parseCivilDate = (value: string): Date =>
  dayjs(value, CIVIL_DATE_FORMAT).toDate()

export const addCivilDays = (value: string, days: number): string =>
  dayjs(value, CIVIL_DATE_FORMAT).add(days, "day").format(CIVIL_DATE_FORMAT)

export const toCivilDate = (date: Date): string =>
  dayjs(date).format(CIVIL_DATE_FORMAT)

export const startOfDayUtc = (date: string, timezone: string): Date =>
  dayjs.tz(date, timezone).toDate()

export const endOfDayUtc = (date: string, timezone: string): Date =>
  oneMillisecondBefore(startOfDayUtc(addCivilDays(date, 1), timezone))

export const toLocalDate = (instant: ConfigType, timezone: string): string =>
  dayjs.utc(instant).tz(timezone).format("YYYY-MM-DD")

const offsetMinutesAt = (instant: number, timezone: string) =>
  dayjs.utc(instant).tz(timezone).utcOffset()

// A wall-clock time (HH:mm or HH:mm:ss) in a timezone, as the instant it names. A time the clocks skip reads an
// hour later; one they repeat reads as its standard-time occurrence. dayjs.tz guesses the
// offset from the system's current one, which makes repeated times depend on today's date,
// so the offsets either side of the day are tried instead.
export const localDateTimeToUtc = (
  date: string,
  time: string,
  timezone: string,
): UtcDatetime => {
  const format = time.length > 5 ? "YYYY-MM-DD HH:mm:ss" : "YYYY-MM-DD HH:mm"
  const wallClock = dayjs.utc(`${date} ${time}`, format).valueOf()
  const day = 24 * 60 * 60 * 1000
  const offsets = [
    ...new Set(
      [wallClock - day, wallClock, wallClock + day].map((instant) =>
        offsetMinutesAt(instant, timezone),
      ),
    ),
  ].sort((a, b) => a - b)
  const instantFor = (offset: number) => wallClock - offset * 60 * 1000
  const standard = offsets[0] ?? 0
  const valid = offsets.find(
    (offset) => offsetMinutesAt(instantFor(offset), timezone) === offset,
  )
  return parseUtc(dayjs.utc(instantFor(valid ?? standard)).toDate())
}

export const toLocalTime = (instant: ConfigType, timezone: string): string =>
  dayjs.utc(instant).tz(timezone).format("HH:mm")

export const sameInstant = (a: ConfigType, b: ConfigType): boolean =>
  dayjs(a).isSame(dayjs(b))

export const oneMillisecondBefore = (instant: ConfigType): Date =>
  dayjs(instant).subtract(1, "millisecond").toDate()

export const oneMillisecondAfter = (instant: ConfigType): Date =>
  dayjs(instant).add(1, "millisecond").toDate()

const ORDER_PARTS = {
  DMY: ["DD", "MM", "YYYY"],
  MDY: ["MM", "DD", "YYYY"],
  YMD: ["YYYY", "MM", "DD"],
} as const

type OrderParts = typeof ORDER_PARTS

type DateFormatPattern<
  Order extends DateOrder = DateOrder,
  Separator extends DateSeparator = DateSeparator,
> = Order extends DateOrder
  ? Separator extends DateSeparator
    ? `${OrderParts[Order][0]}${Separator}${OrderParts[Order][1]}${Separator}${OrderParts[Order][2]}`
    : never
  : never

export const composeDateFormatPattern = <
  O extends DateOrder,
  S extends DateSeparator,
>(
  order: O,
  separator: S,
): DateFormatPattern<O, S> =>
  ORDER_PARTS[order].join(separator) as DateFormatPattern<O, S>

/**
 * Importers MUST consult `dateOrder` when parsing user-uploaded date strings.
 * `dateSeparator` is cosmetic — accept any of `/ - .` regardless.
 */
export const formatDate = (
  instant: UtcDatetime,
  tz: string,
  opts: { order?: DateOrder; separator?: DateSeparator } = {},
): DateString =>
  dayjs
    .utc(instant)
    .tz(tz)
    .format(
      composeDateFormatPattern(
        opts.order ?? DEFAULT_DATE_ORDER,
        opts.separator ?? DEFAULT_DATE_SEPARATOR,
      ),
    ) as DateString

export const formatWorkspaceDate = (
  instant: string | Date,
  settings: Pick<
    WorkspaceGeneralSettings,
    "timezone" | "dateOrder" | "dateSeparator"
  >,
) =>
  formatDate(parseUtc(instant), settings.timezone, {
    order: settings.dateOrder,
    separator: settings.dateSeparator,
  })

export const formatCivilDate = (
  value: string,
  opts: { order?: DateOrder; separator?: DateSeparator } = {},
): DateString =>
  dayjs(value, CIVIL_DATE_FORMAT).format(
    composeDateFormatPattern(
      opts.order ?? DEFAULT_DATE_ORDER,
      opts.separator ?? DEFAULT_DATE_SEPARATOR,
    ),
  ) as DateString

export const formatActivityTimestamp = (
  instant: UtcDatetime,
  timezone: string,
  now: UtcDatetime,
) => {
  const local = dayjs.utc(instant).tz(timezone)
  const time = local.format("HH:mm")
  const localDate = toLocalDate(instant, timezone)
  const today = toLocalDate(now, timezone)

  if (localDate === today) return `Today · ${time}`
  if (localDate === addCivilDays(today, -1)) return `Yesterday · ${time}`

  const sameYear = localDate.slice(0, 4) === today.slice(0, 4)
  return `${local.format(sameYear ? "D MMM" : "D MMM YYYY")} · ${time}`
}

export const formatLongLocalDate = (instant: UtcDatetime, timezone: string) =>
  dayjs.utc(instant).tz(timezone).format("dddd, D MMMM")

export type IsoWeek = { year: number; week: number }

const civil = (value: string) => dayjs(value, CIVIL_DATE_FORMAT)

// A week belongs to the year that holds its Thursday, so 28 Dec 2026 and 1 Jan 2027 are both in 2026-W53.
export const isoWeekOf = (date: string): IsoWeek => {
  const day = civil(date)
  return { year: day.isoWeekYear(), week: day.isoWeek() }
}

export const isoWeekKey = ({ year, week }: IsoWeek) =>
  `${year}-W${String(week).padStart(2, "0")}`

export const isoWeekDays = (date: string): string[] => {
  const monday = civil(date).startOf("isoWeek")
  return Array.from({ length: 7 }, (_, offset) =>
    monday.add(offset, "day").format(CIVIL_DATE_FORMAT),
  )
}

export const formatCivilRange = (start: string, end: string) => {
  const from = civil(start)
  const to = civil(end)
  if (from.isSame(to, "month")) {
    return `${from.format("D")} – ${to.format("D MMM")}`
  }
  return `${from.format("D MMM")} – ${to.format("D MMM")}`
}

export const formatWeekLabel = (date: string) => {
  const days = isoWeekDays(date)
  const { week } = isoWeekOf(date)
  return `Week ${week} · ${formatCivilRange(days[0], days[6])}`
}

export const formatDayLabel = (date: string) => civil(date).format("ddd D MMM")

export const formatMonthName = (date: string) => civil(date).format("MMMM")

export const formatShortMonthName = (date: string) => civil(date).format("MMM")

export const formatYear = (date: string) => civil(date).format("YYYY")

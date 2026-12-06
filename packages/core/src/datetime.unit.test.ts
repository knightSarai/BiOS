import { describe, expect, it, vi } from "vitest"
import {
  addCivilDays,
  addSeconds,
  composeDateFormatPattern,
  endOfDayUtc,
  formatActivityTimestamp,
  formatWorkspaceDate,
  formatCivilDate,
  formatDate,
  formatDayLabel,
  formatMonthName,
  formatShortMonthName,
  formatWeekLabel,
  formatYear,
  fromUnixSeconds,
  isoWeekDays,
  isoWeekKey,
  isoWeekOf,
  isCivilDate,
  localDateTimeToUtc,
  parseCivilDate,
  oneMillisecondAfter,
  oneMillisecondBefore,
  parseIsoInstant,
  parseUtc,
  sameInstant,
  secondsBetween,
  startOfDayUtc,
  toCivilDate,
  toLocalDate,
  toLocalTime,
  utcPlusSeconds,
} from "./datetime"

describe("parseUtc", () => {
  describe("accepts and canonicalizes valid input", () => {
    it("returns canonical ISO for canonical UTC string", () => {
      expect(parseUtc("2026-05-03T22:30:00.000Z")).toBe(
        "2026-05-03T22:30:00.000Z"
      )
    })

    it("pads milliseconds when input has Z but no fractional seconds", () => {
      expect(parseUtc("2026-05-03T22:30:00Z")).toBe("2026-05-03T22:30:00.000Z")
    })

    it("accepts 1- or 2-digit milliseconds", () => {
      expect(parseUtc("2026-05-03T22:30:00.5Z")).toBe(
        "2026-05-03T22:30:00.500Z"
      )
      expect(parseUtc("2026-05-03T22:30:00.05Z")).toBe(
        "2026-05-03T22:30:00.050Z"
      )
    })

    it("canonicalizes +00:00 offset to Z", () => {
      expect(parseUtc("2026-05-03T22:30:00+00:00")).toBe(
        "2026-05-03T22:30:00.000Z"
      )
      expect(parseUtc("2026-05-03T22:30:00.000+00:00")).toBe(
        "2026-05-03T22:30:00.000Z"
      )
    })

    it("accepts a valid Date object via toISOString", () => {
      const d = new Date("2026-05-03T22:30:00.000Z")
      expect(parseUtc(d)).toBe("2026-05-03T22:30:00.000Z")
    })
  })

  describe("rejects ambiguous or non-UTC input", () => {
    it("rejects a naive datetime string with no timezone marker", () => {
      expect(() => parseUtc("2026-05-03T22:30:00")).toThrow(TypeError)
    })

    it("rejects ISO strings with non-zero offsets", () => {
      expect(() => parseUtc("2026-05-03T22:30:00+10:00")).toThrow(TypeError)
      expect(() => parseUtc("2026-05-03T22:30:00-05:00")).toThrow(TypeError)
    })

    it("rejects date-only strings", () => {
      expect(() => parseUtc("2026-05-03")).toThrow(TypeError)
    })

    it("rejects space-separated datetime", () => {
      expect(() => parseUtc("2026-05-03 22:30:00Z")).toThrow(TypeError)
    })

    it("rejects garbage strings", () => {
      expect(() => parseUtc("not a date")).toThrow(TypeError)
      expect(() => parseUtc("")).toThrow(TypeError)
    })

    it("rejects shape-valid but semantically invalid dates", () => {
      expect(() => parseUtc("2026-13-99T99:99:99Z")).toThrow(TypeError)
    })

    it("rejects rollover dates without silently shifting the instant", () => {
      expect(() => parseUtc("2026-02-31T22:30:00Z")).toThrow(TypeError)
      expect(() => parseUtc("2026-05-03T24:00:00Z")).toThrow(TypeError)
      expect(() => parseUtc("2026-13-01T00:00:00Z")).toThrow(TypeError)
      expect(() => parseUtc("2026-04-31T00:00:00Z")).toThrow(TypeError)
    })
  })

  describe("rejects invalid Date and non-string/non-Date input", () => {
    it("rejects an Invalid Date object", () => {
      expect(() => parseUtc(new Date("not a date"))).toThrow(TypeError)
    })

    it("rejects null, undefined, and other non-string/non-Date values", () => {
      expect(() => parseUtc(null as unknown as string)).toThrow(TypeError)
      expect(() => parseUtc(undefined as unknown as string)).toThrow(TypeError)
      expect(() => parseUtc(0 as unknown as string)).toThrow(TypeError)
      expect(() => parseUtc({} as unknown as string)).toThrow(TypeError)
    })
  })
})

describe("utcPlusSeconds", () => {
  it("returns a canonical UtcDatetime the given number of seconds ahead", () => {
    const before = Date.now()
    const result = utcPlusSeconds(300)
    const after = Date.now()

    expect(parseUtc(result)).toBe(result)
    expect(new Date(result).getTime()).toBeGreaterThanOrEqual(before + 300_000)
    expect(new Date(result).getTime()).toBeLessThanOrEqual(after + 300_000)
  })
})

describe("fromUnixSeconds", () => {
  it("turns epoch seconds into a UtcDatetime", () => {
    expect(fromUnixSeconds(0)).toBe("1970-01-01T00:00:00.000Z")
    expect(fromUnixSeconds(1_800_000_000)).toBe("2027-01-15T08:00:00.000Z")
  })
})

describe("addSeconds", () => {
  it("moves an instant by whole and fractional seconds", () => {
    const start = parseUtc("2026-11-07T10:00:00.000Z")
    expect(addSeconds(start, 90)).toBe("2026-11-07T10:01:30.000Z")
    expect(addSeconds(start, 1.5)).toBe("2026-11-07T10:00:01.500Z")
    expect(addSeconds(start, -60)).toBe("2026-11-07T09:59:00.000Z")
  })

  it("rounds to the nearest millisecond rather than truncating", () => {
    const epoch = parseUtc("1970-01-01T00:00:00.000Z")
    const start = 1794387600.123
    // A float sum that lands a hair under the millisecond it means.
    expect(addSeconds(epoch, start + 60 - 1e-7)).toBe(
      "2026-11-11T09:01:00.123Z"
    )
    expect(addSeconds(epoch, 0.0004)).toBe("1970-01-01T00:00:00.000Z")
  })
})

describe("secondsBetween", () => {
  it("returns the signed gap in seconds, keeping milliseconds", () => {
    const start = parseUtc("2026-11-07T10:00:00.000Z")
    expect(secondsBetween(start, parseUtc("2026-11-07T10:03:00.250Z"))).toBe(
      180.25
    )
    expect(secondsBetween(parseUtc("2026-11-07T10:03:00.000Z"), start)).toBe(
      -180
    )
  })
})

describe("composeDateFormatPattern", () => {
  it("orders parts correctly per order", () => {
    expect(composeDateFormatPattern("DMY", "-")).toBe("DD-MM-YYYY")
    expect(composeDateFormatPattern("MDY", "-")).toBe("MM-DD-YYYY")
    expect(composeDateFormatPattern("YMD", "-")).toBe("YYYY-MM-DD")
  })
})

describe("formatDate", () => {
  describe("renders each order × separator combination", () => {
    const instant = parseUtc("2026-05-03T22:30:00.000Z")

    it("renders YMD with dash (default)", () => {
      expect(formatDate(instant, "UTC")).toBe("2026-05-03")
    })
    it("renders DMY with dash", () => {
      expect(formatDate(instant, "UTC", { order: "DMY", separator: "-" })).toBe(
        "03-05-2026",
      )
    })
    it("renders MDY with dash", () => {
      expect(formatDate(instant, "UTC", { order: "MDY", separator: "-" })).toBe(
        "05-03-2026",
      )
    })
    it("renders YMD with slash", () => {
      expect(formatDate(instant, "UTC", { order: "YMD", separator: "/" })).toBe(
        "2026/05/03",
      )
    })
    it("renders DMY with slash", () => {
      expect(formatDate(instant, "UTC", { order: "DMY", separator: "/" })).toBe(
        "03/05/2026",
      )
    })
    it("renders MDY with slash", () => {
      expect(formatDate(instant, "UTC", { order: "MDY", separator: "/" })).toBe(
        "05/03/2026",
      )
    })
    it("renders DMY with dot", () => {
      expect(formatDate(instant, "UTC", { order: "DMY", separator: "." })).toBe(
        "03.05.2026",
      )
    })
  })

  describe("shifts the calendar date according to the timezone", () => {
    it("renders the UTC calendar date when tz is 'UTC'", () => {
      const instant = parseUtc("2026-05-03T22:30:00.000Z")
      expect(formatDate(instant, "UTC")).toBe("2026-05-03")
    })

    it("crosses to the next day in Brisbane for late-evening UTC", () => {
      const instant = parseUtc("2026-05-03T22:30:00.000Z")
      expect(
        formatDate(instant, "Australia/Brisbane", {
          order: "DMY",
          separator: "/",
        }),
      ).toBe("04/05/2026")
    })

    it("stays on the same UTC day in Brisbane for early-UTC instants", () => {
      const instant = parseUtc("2026-05-03T06:00:00.000Z")
      expect(
        formatDate(instant, "Australia/Brisbane", {
          order: "DMY",
          separator: "/",
        }),
      ).toBe("03/05/2026")
    })

    it("renders different calendar dates in Brisbane and Auckland for the same instant", () => {
      const instant = parseUtc("2026-05-03T13:00:00.000Z")
      expect(formatDate(instant, "Australia/Brisbane")).toBe("2026-05-03")
      expect(formatDate(instant, "Pacific/Auckland")).toBe("2026-05-04")
    })
  })

  describe("respects DST when shifting the calendar date", () => {
    it("uses NZDT (UTC+13) for Auckland in January", () => {
      const instant = parseUtc("2026-01-15T11:00:00.000Z")
      expect(formatDate(instant, "Pacific/Auckland")).toBe("2026-01-16")
    })

    it("uses NZST (UTC+12) for Auckland in July", () => {
      const instant = parseUtc("2026-07-15T11:00:00.000Z")
      expect(formatDate(instant, "Pacific/Auckland")).toBe("2026-07-15")
    })

    it("Brisbane has no DST so its offset is constant year-round", () => {
      const jan = parseUtc("2026-01-15T14:00:00.000Z")
      const jul = parseUtc("2026-07-15T14:00:00.000Z")
      expect(formatDate(jan, "Australia/Brisbane")).toBe("2026-01-16")
      expect(formatDate(jul, "Australia/Brisbane")).toBe("2026-07-16")
    })
  })

  describe("rejects invalid runtime input", () => {
    it("throws on an unknown IANA timezone", () => {
      const instant = parseUtc("2026-05-03T22:30:00.000Z")
      expect(() =>
        formatDate(instant, "Pacific/Aucklandd", {
          order: "DMY",
          separator: "/",
        }),
      ).toThrow()
    })
  })
})

describe("startOfDayUtc", () => {
  it.each([
    ["2026-07-15", "2026-07-14T14:00:00.000Z"],
    ["2026-01-15", "2026-01-14T13:00:00.000Z"],
    ["2026-10-04", "2026-10-03T14:00:00.000Z"],
    ["2026-10-05", "2026-10-04T13:00:00.000Z"],
    ["2026-04-05", "2026-04-04T13:00:00.000Z"],
    ["2026-04-06", "2026-04-05T14:00:00.000Z"],
  ])("resolves Sydney midnight for %s", (date, expected) => {
    const instant = startOfDayUtc(date, "Australia/Sydney")

    expect(instant.toISOString()).toBe(expected)
  })

  it("documents dayjs resolution when local midnight does not exist", () => {
    const instant = startOfDayUtc("2018-11-04", "America/Sao_Paulo")

    expect(instant.toISOString()).toBe("2018-11-04T03:00:00.000Z")
  })
})

describe("endOfDayUtc", () => {
  it.each([
    ["2026-07-15", "2026-07-15T13:59:59.999Z"],
    ["2026-01-15", "2026-01-15T12:59:59.999Z"],
    ["2026-10-03", "2026-10-03T13:59:59.999Z"],
    ["2026-10-04", "2026-10-04T12:59:59.999Z"],
    ["2026-04-04", "2026-04-04T12:59:59.999Z"],
    ["2026-04-05", "2026-04-05T13:59:59.999Z"],
  ])("resolves Sydney end of day for %s", (date, expected) => {
    const instant = endOfDayUtc(date, "Australia/Sydney")

    expect(instant.toISOString()).toBe(expected)
  })

  it("preserves 23:59:59.999 precision", () => {
    const instant = endOfDayUtc("2026-08-01", "Australia/Sydney")

    expect(instant.toISOString()).toBe("2026-08-01T13:59:59.999Z")
  })
})

describe("toLocalDate", () => {
  it("returns tomorrow in Sydney for a UTC instant before Sydney midnight", () => {
    const date = toLocalDate(
      new Date("2026-07-07T15:00:00.000Z"),
      "Australia/Sydney",
    )

    expect(date).toBe("2026-07-08")
  })

  it("round-trips a Sydney civil date boundary", () => {
    const instant = startOfDayUtc("2026-01-15", "Australia/Sydney")

    expect(toLocalDate(instant, "Australia/Sydney")).toBe("2026-01-15")
  })
})

describe("parseIsoInstant", () => {
  it("normalises Z and numeric offsets to UTC", () => {
    expect(parseIsoInstant("2026-12-06T09:30:00Z")).toBe("2026-12-06T09:30:00.000Z")
    expect(parseIsoInstant("2026-12-06T09:30:00+10:00")).toBe("2026-12-05T23:30:00.000Z")
    expect(parseIsoInstant("2026-12-06T21:30:00-05:00")).toBe("2026-12-07T02:30:00.000Z")
    expect(parseIsoInstant("2026-12-06T09:30:00+05:45")).toBe("2026-12-06T03:45:00.000Z")
    expect(parseIsoInstant("2026-12-06t09:30:00z")).toBe("2026-12-06T09:30:00.000Z")
  })

  it("reads years 0-99 as written, not as 19xx", () => {
    expect(parseIsoInstant("0050-03-01T12:00:00Z")).toBe("0050-03-01T12:00:00.000Z")
    expect(parseIsoInstant("0000-01-01T00:00:00Z")).toBe("0000-01-01T00:00:00.000Z")
    expect(parseIsoInstant("0099-12-31T23:30:00-01:00")).toBe("0100-01-01T00:30:00.000Z")
  })

  it("keeps milliseconds and truncates finer fractions", () => {
    expect(parseIsoInstant("2026-12-06T09:30:00.5+01:00")).toBe("2026-12-06T08:30:00.500Z")
    expect(parseIsoInstant("2026-12-06T09:30:00.123456Z")).toBe("2026-12-06T09:30:00.123Z")
  })

  it("rejects impossible dates, times and offsets", () => {
    for (const value of [
      "2026-02-30T09:30:00Z",
      "2026-12-06T24:00:00Z",
      "2026-12-06T09:60:00Z",
      "2026-12-06T09:30:00+15:00",
      "2026-12-06T09:30:00+10:60",
      "2026-12-06T09:30:00",
      "2026-12-06T09:30Z",
      "2026-12-06 09:30:00Z",
      "yesterday",
    ]) {
      expect(() => parseIsoInstant(value), value).toThrow(TypeError)
    }
  })
})

describe("localDateTimeToUtc / toLocalTime", () => {
  it("accepts seconds on the wall-clock time", () => {
    expect(localDateTimeToUtc("2026-01-15", "18:30:15", "Australia/Sydney")).toBe(
      "2026-01-15T07:30:15.000Z",
    )
  })

  it("reads a wall-clock time in the workspace timezone", () => {
    expect(localDateTimeToUtc("2026-01-15", "18:30", "Australia/Sydney")).toBe(
      "2026-01-15T07:30:00.000Z",
    )
  })

  it("uses the offset in force on that day, either side of a DST change", () => {
    expect(localDateTimeToUtc("2026-03-07", "09:00", "America/New_York")).toBe(
      "2026-03-07T14:00:00.000Z",
    )
    expect(localDateTimeToUtc("2026-03-09", "09:00", "America/New_York")).toBe(
      "2026-03-09T13:00:00.000Z",
    )
    expect(localDateTimeToUtc("2026-04-05", "06:00", "Australia/Sydney")).toBe(
      "2026-04-04T20:00:00.000Z",
    )
  })

  it("reads times on the day of a DST change by the offset at that moment", () => {
    expect(localDateTimeToUtc("2026-03-08", "01:30", "America/New_York")).toBe(
      "2026-03-08T06:30:00.000Z",
    )
    expect(localDateTimeToUtc("2026-03-08", "03:30", "America/New_York")).toBe(
      "2026-03-08T07:30:00.000Z",
    )
  })

  it("reads a skipped time an hour later and a repeated one as standard time", () => {
    expect(localDateTimeToUtc("2026-03-08", "02:30", "America/New_York")).toBe(
      "2026-03-08T07:30:00.000Z",
    )
    expect(localDateTimeToUtc("2026-11-01", "01:30", "America/New_York")).toBe(
      "2026-11-01T06:30:00.000Z",
    )
  })

  it.each([
    ["summer", "2026-07-15T12:00:00.000Z"],
    ["winter", "2026-01-15T12:00:00.000Z"],
  ])(
    "reads a repeated time the same way whatever today's date is (%s)",
    (_, today) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date(today))
      try {
        expect(
          localDateTimeToUtc("2026-11-01", "01:30", "America/New_York"),
        ).toBe("2026-11-01T06:30:00.000Z")
        expect(
          localDateTimeToUtc("2026-04-05", "02:30", "Australia/Sydney"),
        ).toBe("2026-04-04T16:30:00.000Z")
        expect(localDateTimeToUtc("2026-10-25", "01:30", "Europe/London")).toBe(
          "2026-10-25T01:30:00.000Z",
        )
        expect(
          localDateTimeToUtc("2026-03-08", "02:30", "America/New_York"),
        ).toBe("2026-03-08T07:30:00.000Z")
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it("round-trips through toLocalTime", () => {
    const instant = localDateTimeToUtc("2026-07-01", "07:05", "Europe/London")

    expect(instant).toBe("2026-07-01T06:05:00.000Z")
    expect(toLocalTime(instant, "Europe/London")).toBe("07:05")
    expect(toLocalDate(instant, "Europe/London")).toBe("2026-07-01")
  })
})

describe("sameInstant", () => {
  it("compares at millisecond precision", () => {
    expect(
      sameInstant(
        new Date("2026-07-07T15:00:00.000Z"),
        new Date("2026-07-07T15:00:00.000Z"),
      ),
    ).toBe(true)
    expect(
      sameInstant(
        new Date("2026-07-07T15:00:00.000Z"),
        new Date("2026-07-07T15:00:00.001Z"),
      ),
    ).toBe(false)
  })
})

describe("oneMillisecondBefore / oneMillisecondAfter", () => {
  it("shifts an instant by exactly one millisecond", () => {
    const instant = new Date("2026-08-01T00:00:00.000Z")

    expect(oneMillisecondBefore(instant).toISOString()).toBe(
      "2026-07-31T23:59:59.999Z",
    )
    expect(oneMillisecondAfter(instant).toISOString()).toBe(
      "2026-08-01T00:00:00.001Z",
    )
  })
})

describe("isCivilDate", () => {
  it.each([
    ["a plain calendar date", "2026-08-01"],
    ["a leap-year Feb 29", "2028-02-29"],
  ])("accepts %s", (_caseName, value) => {
    expect(isCivilDate(value)).toBe(true)
  })

  it.each([
    ["a day that overflows the month", "2026-02-30"],
    ["Feb 29 outside a leap year", "2026-02-29"],
    ["a thirteenth month", "2026-13-01"],
    ["an unpadded date", "2026-8-1"],
    ["an ISO timestamp", "2026-08-01T00:00:00Z"],
    ["an empty string", ""],
  ])("rejects %s", (_caseName, value) => {
    expect(isCivilDate(value)).toBe(false)
  })
})

describe("parseCivilDate / toCivilDate", () => {
  it("parses a civil date as local midnight of that calendar day", () => {
    expect(parseCivilDate("2026-09-01")).toEqual(new Date(2026, 8, 1))
  })

  it.each(["2026-09-01", "2028-02-29", "2026-12-31"])(
    "round-trips %s through a Date without shifting the day",
    (value) => {
      expect(toCivilDate(parseCivilDate(value))).toBe(value)
    },
  )
})

describe("addCivilDays", () => {
  it.each([
    ["2026-09-01", 1, "2026-09-02"],
    ["2026-08-31", 1, "2026-09-01"],
    ["2026-12-31", 1, "2027-01-01"],
    ["2028-02-28", 1, "2028-02-29"],
    ["2026-02-28", 1, "2026-03-01"],
    ["2026-09-01", -1, "2026-08-31"],
    ["2026-09-01", 0, "2026-09-01"],
  ])("%s + %i day(s) = %s", (value, days, expected) => {
    expect(addCivilDays(value, days)).toBe(expected)
  })
})

describe("formatCivilDate", () => {
  it("defaults to YMD with dashes", () => {
    expect(formatCivilDate("2026-09-01")).toBe("2026-09-01")
  })

  it.each([
    ["DMY", "/", "01/09/2026"],
    ["MDY", "/", "09/01/2026"],
    ["YMD", "/", "2026/09/01"],
    ["DMY", ".", "01.09.2026"],
    ["DMY", "-", "01-09-2026"],
  ] as const)("renders %s with %s as %s", (order, separator, expected) => {
    expect(formatCivilDate("2026-09-01", { order, separator })).toBe(expected)
  })
})

describe("formatActivityTimestamp", () => {
  const timezone = "Australia/Brisbane"
  const now = parseUtc("2026-09-15T02:30:00.000Z")

  it("labels an instant on the same local day as Today", () => {
    expect(
      formatActivityTimestamp(
        parseUtc("2026-09-14T23:42:00.000Z"),
        timezone,
        now,
      ),
    ).toBe("Today · 09:42")
  })

  it("labels an instant on the previous local day as Yesterday", () => {
    expect(
      formatActivityTimestamp(
        parseUtc("2026-09-13T23:04:00.000Z"),
        timezone,
        now,
      ),
    ).toBe("Yesterday · 09:04")
  })

  it("renders day and month for an earlier day in the same local year", () => {
    expect(
      formatActivityTimestamp(
        parseUtc("2026-03-18T01:04:00.000Z"),
        timezone,
        now,
      ),
    ).toBe("18 Mar · 11:04")
  })

  it("includes the year when the local year differs from now", () => {
    expect(
      formatActivityTimestamp(
        parseUtc("2025-03-03T23:36:00.000Z"),
        timezone,
        now,
      ),
    ).toBe("4 Mar 2025 · 09:36")
  })

  it.each([
    ["UTC", "Yesterday · 22:00"],
    [timezone, "Today · 08:00"],
  ])("labels an instant by its %s calendar day as %s", (zone, expected) => {
    expect(
      formatActivityTimestamp(
        parseUtc("2026-09-14T22:00:00.000Z"),
        zone,
        now,
      ),
    ).toBe(expected)
  })
})

describe("formatWorkspaceDate", () => {
  it("renders the instant in the workspace timezone with its date order and separator", () => {
    const result = formatWorkspaceDate("2026-05-03T22:30:00.000Z", {
      timezone: "Australia/Brisbane",
      dateOrder: "DMY",
      dateSeparator: "/",
    })

    expect(result).toBe("04/05/2026")
  })
})

describe("ISO weeks", () => {
  it("puts a week that spans New Year in the year holding its Thursday", () => {
    expect(isoWeekOf("2026-12-28")).toEqual({ year: 2026, week: 53 })
    expect(isoWeekOf("2027-01-03")).toEqual({ year: 2026, week: 53 })
    expect(isoWeekOf("2027-01-04")).toEqual({ year: 2027, week: 1 })
    expect(isoWeekOf("2025-12-29")).toEqual({ year: 2026, week: 1 })
  })

  it("keys weeks with a padded number", () => {
    expect(isoWeekKey({ year: 2026, week: 4 })).toBe("2026-W04")
  })

  it("lists Monday to Sunday", () => {
    expect(isoWeekDays("2026-11-01")).toEqual([
      "2026-10-26",
      "2026-10-27",
      "2026-10-28",
      "2026-10-29",
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
    ])
  })

  it("labels weeks within and across months", () => {
    expect(formatWeekLabel("2026-11-01")).toBe("Week 44 · 26 Oct – 1 Nov")
    expect(formatWeekLabel("2026-11-04")).toBe("Week 45 · 2 – 8 Nov")
  })

  it("labels days and months", () => {
    expect(formatDayLabel("2026-11-01")).toBe("Sun 1 Nov")
    expect(formatMonthName("2026-11-01")).toBe("November")
    expect(formatShortMonthName("2026-11-01")).toBe("Nov")
    expect(formatYear("2026-11-01")).toBe("2026")
  })
})

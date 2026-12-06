import { describe, expect, it } from "vitest"
import { parseUtc } from "@knight-os/core/datetime"
import { splitByLocalDay } from "./timers"

const entry = (startedAt: string, endedAt: string | null) => ({
  startedAt: parseUtc(startedAt),
  endedAt: endedAt === null ? null : parseUtc(endedAt),
  reconciledEnd: null,
})

const wide = { from: parseUtc("2026-01-01T00:00:00.000Z"), to: parseUtc("2027-01-01T00:00:00.000Z") }

describe("splitByLocalDay", () => {
  it("splits an entry that crosses local midnight", () => {
    const parts = splitByLocalDay(
      entry("2026-12-05T12:30:00.000Z", "2026-12-05T13:30:00.000Z"),
      parseUtc("2026-12-06T00:00:00.000Z"),
      wide.from,
      wide.to,
      "Australia/Sydney"
    )
    expect(parts).toEqual([
      { day: "2026-12-05", seconds: 30 * 60 },
      { day: "2026-12-06", seconds: 30 * 60 },
    ])
  })

  it("clips to the requested range and to now for a running entry", () => {
    const parts = splitByLocalDay(
      entry("2026-12-04T22:00:00.000Z", null),
      parseUtc("2026-12-05T02:00:00.000Z"),
      parseUtc("2026-12-05T00:00:00.000Z"),
      parseUtc("2026-12-06T00:00:00.000Z"),
      "UTC"
    )
    expect(parts).toEqual([{ day: "2026-12-05", seconds: 2 * 3600 }])
  })

  it("counts real elapsed time across a daylight saving change", () => {
    const springForward = splitByLocalDay(
      entry("2026-10-03T13:00:00.000Z", "2026-10-04T13:00:00.000Z"),
      parseUtc("2026-10-05T00:00:00.000Z"),
      wide.from,
      wide.to,
      "Australia/Sydney"
    )
    expect(springForward).toEqual([
      { day: "2026-10-03", seconds: 3600 },
      { day: "2026-10-04", seconds: 23 * 3600 },
    ])
    const total = springForward.reduce((sum, part) => sum + part.seconds, 0)
    expect(total).toBe(24 * 3600)
  })
})

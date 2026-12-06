import { describe, expect, it } from "vitest"
import { resolveFilesBaseUrl, resolveFilesPort } from "./files-origin"

describe("resolveFilesPort", () => {
  it("defaults to 3001", () => {
    expect(resolveFilesPort({})).toBe(3001)
    expect(resolveFilesPort({ FILES_PORT: " " })).toBe(3001)
  })

  it("reads a positive port", () => {
    expect(resolveFilesPort({ FILES_PORT: "3101" })).toBe(3101)
  })

  it.each(["0", "-1", "3.5", "abc", "70000"])("rejects %s", (FILES_PORT) => {
    expect(() => resolveFilesPort({ FILES_PORT })).toThrow(/FILES_PORT/)
  })
})

describe("resolveFilesBaseUrl", () => {
  it("defaults to uploads.bios.localhost on the files port outside production", () => {
    expect(resolveFilesBaseUrl({})).toBe("http://uploads.bios.localhost:3001")
    expect(resolveFilesBaseUrl({ NODE_ENV: "development", FILES_PORT: "3101" })).toBe(
      "http://uploads.bios.localhost:3101"
    )
  })

  it("trims and strips trailing slashes from FILES_BASE_URL", () => {
    expect(resolveFilesBaseUrl({ FILES_BASE_URL: " https://uploads.bios.test/// " })).toBe(
      "https://uploads.bios.test"
    )
    expect(resolveFilesBaseUrl({ FILES_BASE_URL: "https://cdn.bios.test/files/" })).toBe(
      "https://cdn.bios.test/files"
    )
  })

  it.each(["uploads.bios.test", "ftp://uploads.bios.test", "javascript:alert(1)"])(
    "rejects %s",
    (FILES_BASE_URL) => {
      expect(() => resolveFilesBaseUrl({ FILES_BASE_URL })).toThrow(/FILES_BASE_URL/)
    }
  )

  it("requires FILES_BASE_URL in production", () => {
    expect(() => resolveFilesBaseUrl({ NODE_ENV: "production" })).toThrow(
      /FILES_BASE_URL is required/
    )
  })

  it("refuses the app origin in production", () => {
    expect(() =>
      resolveFilesBaseUrl({
        NODE_ENV: "production",
        FILES_BASE_URL: "https://app.bios.test/files",
        APP_ORIGIN: "https://app.bios.test",
      })
    ).toThrow(/different origin/)
    expect(() =>
      resolveFilesBaseUrl({
        NODE_ENV: "production",
        FILES_BASE_URL: "https://app.bios.test",
        BETTER_AUTH_URL: "https://app.bios.test/",
      })
    ).toThrow(/different origin/)
  })

  it("accepts a separate origin in production", () => {
    expect(
      resolveFilesBaseUrl({
        NODE_ENV: "production",
        FILES_BASE_URL: "https://uploads.bios.test",
        APP_ORIGIN: "https://app.bios.test",
      })
    ).toBe("https://uploads.bios.test")
  })
})

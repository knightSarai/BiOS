import { describe, expect, it } from "vitest"
import { buildFileUrl } from "./file-url"

const ids = { workspaceId: "ws-1", fileId: "file-1" }
const FILES = "https://uploads.bios.test"

describe("buildFileUrl", () => {
  it("serves from /f on the files host", () => {
    expect(buildFileUrl({ baseUrl: FILES, ...ids })).toBe("https://uploads.bios.test/f/ws-1/file-1")
    expect(buildFileUrl({ baseUrl: FILES, ...ids, filename: "photo.png" })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1/photo.png"
    )
    expect(buildFileUrl({ baseUrl: "http://uploads.localhost:3001", ...ids })).toBe(
      "http://uploads.localhost:3001/f/ws-1/file-1"
    )
  })

  it("drops trailing slashes from the base URL", () => {
    expect(buildFileUrl({ baseUrl: `${FILES}///`, ...ids })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1"
    )
  })

  it("encodes the ids and the filename", () => {
    expect(buildFileUrl({ baseUrl: FILES, ...ids, filename: "Résumé #1?.pdf" })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1/R%C3%A9sum%C3%A9%20%231%3F.pdf"
    )
    expect(buildFileUrl({ baseUrl: FILES, workspaceId: "ws/1", fileId: "a?b" })).toBe(
      "https://uploads.bios.test/f/ws%2F1/a%3Fb"
    )
  })

  it("asks for a download with ?download=1", () => {
    expect(buildFileUrl({ baseUrl: FILES, ...ids, filename: "plan.pdf", download: true })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1/plan.pdf?download=1"
    )
    expect(buildFileUrl({ baseUrl: FILES, ...ids, download: true })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1?download=1"
    )
  })
})

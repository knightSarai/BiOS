import { describe, expect, it } from "vitest"
import { buildFileUrl } from "./file-url"

const ids = { workspaceId: "ws-1", fileId: "file-1" }

describe("buildFileUrl", () => {
  it("serves from /api/files on the app origin without a files base URL", () => {
    expect(buildFileUrl({ baseUrl: null, ...ids })).toBe("/api/files/ws-1/file-1")
    expect(buildFileUrl({ baseUrl: "", ...ids, filename: "photo.png" })).toBe(
      "/api/files/ws-1/file-1/photo.png"
    )
  })

  it("serves from /f on the uploads host", () => {
    expect(
      buildFileUrl({ baseUrl: "https://uploads.bios.test", ...ids, filename: "photo.png" })
    ).toBe("https://uploads.bios.test/f/ws-1/file-1/photo.png")
  })

  it("drops trailing slashes from the base URL", () => {
    expect(buildFileUrl({ baseUrl: "https://uploads.bios.test///", ...ids })).toBe(
      "https://uploads.bios.test/f/ws-1/file-1"
    )
  })

  it("encodes the filename", () => {
    expect(buildFileUrl({ baseUrl: null, ...ids, filename: "Résumé #1?.pdf" })).toBe(
      "/api/files/ws-1/file-1/R%C3%A9sum%C3%A9%20%231%3F.pdf"
    )
  })

  it("asks for a download with ?download=1", () => {
    expect(buildFileUrl({ baseUrl: null, ...ids, filename: "plan.pdf", download: true })).toBe(
      "/api/files/ws-1/file-1/plan.pdf?download=1"
    )
    expect(
      buildFileUrl({ baseUrl: "https://uploads.bios.test", ...ids, download: true })
    ).toBe("https://uploads.bios.test/f/ws-1/file-1?download=1")
  })
})

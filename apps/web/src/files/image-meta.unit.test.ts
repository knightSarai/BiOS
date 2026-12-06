import { describe, expect, it } from "vitest"
import { rgbaToThumbHash } from "thumbhash"
import {
  formatFileSize,
  isInlineImageMime,
  thumbhashToDataUrl,
} from "./image-meta"

const sampleThumbhash = () => {
  const size = 8
  const rgba = new Uint8Array(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    rgba.set([i * 4, 128, 255 - i * 4, 255], i * 4)
  }
  const hash = rgbaToThumbHash(size, size, rgba)
  return btoa(Array.from(hash, (byte) => String.fromCharCode(byte)).join(""))
}

describe("formatFileSize", () => {
  it("picks the largest unit that keeps the number readable", () => {
    expect(formatFileSize(0)).toBe("0 B")
    expect(formatFileSize(1023)).toBe("1023 B")
    expect(formatFileSize(1024)).toBe("1 KB")
    expect(formatFileSize(1536)).toBe("1.5 KB")
    expect(formatFileSize(50 * 1024 * 1024)).toBe("50 MB")
    expect(formatFileSize(3.25 * 1024 ** 3)).toBe("3.3 GB")
    expect(formatFileSize(5000 * 1024 ** 3)).toBe("5000 GB")
  })

  it("shows nothing for a size that isn't one", () => {
    expect(formatFileSize(-1)).toBe("")
    expect(formatFileSize(Number.NaN)).toBe("")
  })
})

describe("isInlineImageMime", () => {
  it("accepts only raster images the files host serves inline", () => {
    for (const type of [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "image/avif",
      "IMAGE/PNG",
    ]) {
      expect(isInlineImageMime(type)).toBe(true)
    }
    for (const type of [
      "image/svg+xml",
      "image/heic",
      "application/pdf",
      "text/html",
      "",
    ]) {
      expect(isInlineImageMime(type)).toBe(false)
    }
  })
})

describe("thumbhashToDataUrl", () => {
  it("decodes a thumbhash to a PNG data URL", () => {
    const hash = sampleThumbhash()
    expect(thumbhashToDataUrl(hash)).toMatch(/^data:image\/png;base64,/)
    const urlSafe = hash.replaceAll("+", "-").replaceAll("/", "_")
    expect(thumbhashToDataUrl(urlSafe.replace(/=+$/, ""))).toBe(
      thumbhashToDataUrl(hash)
    )
  })

  it("returns null for missing or broken input", () => {
    expect(thumbhashToDataUrl(null)).toBeNull()
    expect(thumbhashToDataUrl(undefined)).toBeNull()
    expect(thumbhashToDataUrl("")).toBeNull()
    expect(thumbhashToDataUrl("%%%not base64%%%")).toBeNull()
  })
})

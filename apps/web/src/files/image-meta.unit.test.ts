import { describe, expect, it } from "vitest"
import { rgbaToThumbHash } from "thumbhash"
import {
  decodePlanOf,
  formatFileSize,
  isInlineImageMime,
  isPreviewableImageSize,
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

describe("decodePlanOf", () => {
  it("decodes an image whose header fits the pixel budget", () => {
    expect(decodePlanOf({ width: 4000, height: 3000 }, 8 * 1024 * 1024)).toBe("decode")
  })

  it("keeps the header size and skips decoding a huge image, however small the file", () => {
    expect(decodePlanOf({ width: 20_000, height: 20_000 }, 200 * 1024)).toBe("header-only")
  })

  it("skips an image whose header declares a side the app can't store", () => {
    expect(decodePlanOf({ width: 70_000, height: 10 }, 10 * 1024)).toBe("skip")
  })

  it("decodes a modest file with an unreadable header and skips a large one", () => {
    expect(decodePlanOf(null, 5 * 1024 * 1024)).toBe("decode")
    expect(decodePlanOf(null, 40 * 1024 * 1024)).toBe("skip")
  })
})

describe("isPreviewableImageSize", () => {
  it("previews an image within the pixel budget or of unknown size", () => {
    expect(isPreviewableImageSize(4000, 3000)).toBe(true)
    expect(isPreviewableImageSize(8000, 8000)).toBe(true)
    expect(isPreviewableImageSize(null, null)).toBe(true)
    expect(isPreviewableImageSize(100_000, null)).toBe(true)
  })

  it("refuses an image over the pixel budget or wider than the app stores", () => {
    expect(isPreviewableImageSize(10_000, 8_000)).toBe(false)
    expect(isPreviewableImageSize(8001, 8000)).toBe(false)
    expect(isPreviewableImageSize(70_000, 10)).toBe(false)
  })
})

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

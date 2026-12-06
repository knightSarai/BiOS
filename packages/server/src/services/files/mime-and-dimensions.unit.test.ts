import { describe, expect, it } from "vitest"
import {
  fileServingPolicy,
  parseImageDimensions,
  PDF_CSP,
  SANDBOX_CSP,
  sniffMimeFromBytes,
} from "./mime-and-dimensions"

const bytesOf = (...parts: Array<string | readonly number[]>) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? [...part].map((character) => character.charCodeAt(0)) : [...part]
    )
  )

const u32be = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
]
const u16be = (value: number) => [(value >>> 8) & 0xff, value & 0xff]
const u16le = (value: number) => [value & 0xff, (value >>> 8) & 0xff]
const u24le = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]
const u32le = (value: number) => [...u16le(value & 0xffff), ...u16le(value >>> 16)]

const png = (width: number, height: number) =>
  bytesOf(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    u32be(13),
    "IHDR",
    u32be(width),
    u32be(height),
    [8, 6, 0, 0, 0],
    u32be(0)
  )

const gif = (width: number, height: number) =>
  bytesOf("GIF89a", u16le(width), u16le(height), [0xf7, 0, 0])

const webpVp8x = (width: number, height: number) =>
  bytesOf("RIFF", u32le(30), "WEBP", "VP8X", u32le(10), [0x10, 0, 0, 0], u24le(width - 1), u24le(height - 1))

const webpVp8l = (width: number, height: number) => {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0
  return bytesOf("RIFF", u32le(26), "WEBP", "VP8L", u32le(5), [0x2f], u32le(bits))
}

const webpVp8 = (width: number, height: number) =>
  bytesOf(
    "RIFF",
    u32le(30),
    "WEBP",
    "VP8 ",
    u32le(18),
    [0x30, 0x01, 0x00],
    [0x9d, 0x01, 0x2a],
    u16le(width),
    u16le(height)
  )

const jpeg = (width: number, height: number) =>
  bytesOf(
    [0xff, 0xd8],
    [0xff, 0xe0],
    u16be(16),
    "JFIF",
    [0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xe1],
    u16be(12),
    "Exif",
    [0, 0, 0, 0, 0, 0],
    [0xff, 0xdb],
    u16be(4),
    [0, 0],
    [0xff, 0xc2],
    u16be(17),
    [8],
    u16be(height),
    u16be(width),
    [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  )

const box = (type: string, ...body: Array<string | readonly number[]>) => {
  const content = bytesOf(...body)
  return [...u32be(content.length + 8), ...bytesOf(type), ...content]
}

const avif = (width: number, height: number) =>
  new Uint8Array([
    ...box("ftyp", "avif", u32be(0), "avif", "mif1", "miaf"),
    ...box(
      "meta",
      u32be(0),
      box("hdlr", u32be(0), u32be(0), "pict", u32be(0), u32be(0), u32be(0), [0]),
      box("iprp", box("ipco", box("ispe", u32be(0), u32be(width), u32be(height))))
    ),
  ])

const mp4 = bytesOf(box("ftyp", "isom", u32be(512), "isom", "iso2", "mp41"))
const m4a = bytesOf(box("ftyp", "M4A ", u32be(0), "M4A ", "isom"))

describe("sniffMimeFromBytes", () => {
  it.each([
    ["image/png", png(1, 1)],
    ["image/jpeg", jpeg(1, 1)],
    ["image/webp", webpVp8x(1, 1)],
    ["image/gif", gif(1, 1)],
    ["image/avif", avif(1, 1)],
    ["application/pdf", bytesOf("%PDF-1.7\n%âãÏÓ\n")],
    ["video/mp4", mp4],
    ["audio/mp4", m4a],
    ["application/zip", bytesOf([0x50, 0x4b, 0x03, 0x04], [20, 0, 0, 0])],
    ["application/gzip", bytesOf([0x1f, 0x8b, 0x08, 0x00])],
    ["audio/mpeg", bytesOf("ID3", [4, 0, 0, 0, 0, 0, 0])],
    ["audio/ogg", bytesOf("OggS", [0, 2])],
    ["audio/wav", bytesOf("RIFF", u32le(36), "WAVE", "fmt ")],
    ["video/webm", bytesOf([0x1a, 0x45, 0xdf, 0xa3], [0x9f, 0x42, 0x82, 0x84], "webm")],
  ])("detects %s from its magic bytes", (expected, bytes) => {
    expect(sniffMimeFromBytes(bytes, "application/octet-stream")).toBe(expected)
  })

  it("trusts the bytes over the declared type", () => {
    expect(sniffMimeFromBytes(png(4, 4), "application/pdf")).toBe("image/png")
  })

  it("keeps a declared office type for a zip container", () => {
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    expect(sniffMimeFromBytes(bytesOf([0x50, 0x4b, 0x03, 0x04]), docx)).toBe(docx)
  })

  it.each([
    ["image/svg+xml", '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ["image/svg+xml", "  <svg onload=alert(1)>"],
    ["text/html", "<!DOCTYPE html><html><body>hi</body></html>"],
    ["text/html", "﻿<HTML><script>alert(1)</script>"],
    ["text/html", "hello <script>alert(1)</script>"],
    ["application/xml", '<?xml version="1.0"?><note>hi</note>'],
  ])("never lets active text pass as a safe image (%s)", (expected, text) => {
    const bytes = new TextEncoder().encode(text)
    expect(sniffMimeFromBytes(bytes, "image/png")).toBe(expected)
  })

  it("refuses a spoofed safe type for unrecognized bytes", () => {
    const bytes = bytesOf("just some text")
    expect(sniffMimeFromBytes(bytes, "image/png")).toBe("application/octet-stream")
    expect(sniffMimeFromBytes(bytes, "application/pdf")).toBe("application/octet-stream")
    expect(sniffMimeFromBytes(bytes, "video/mp4")).toBe("application/octet-stream")
  })

  it("keeps a normalized declared type that never serves inline", () => {
    const bytes = bytesOf("name,age\nKnight,30\n")
    expect(sniffMimeFromBytes(bytes, " Text/CSV; charset=utf-8")).toBe("text/csv")
  })

  it("falls back to octet-stream without a usable declared type", () => {
    expect(sniffMimeFromBytes(bytesOf([0, 1, 2, 3]))).toBe("application/octet-stream")
    expect(sniffMimeFromBytes(bytesOf([0, 1, 2, 3]), "not a mime")).toBe(
      "application/octet-stream"
    )
  })
})

describe("parseImageDimensions", () => {
  it.each([
    ["image/png", png(640, 480)],
    ["image/gif", gif(640, 480)],
    ["image/webp", webpVp8x(640, 480)],
    ["image/webp", webpVp8l(640, 480)],
    ["image/webp", webpVp8(640, 480)],
    ["image/jpeg", jpeg(640, 480)],
    ["image/avif", avif(640, 480)],
  ])("reads %s header dimensions", (mimeType, bytes) => {
    expect(parseImageDimensions(bytes, mimeType)).toEqual({ width: 640, height: 480 })
  })

  it("rejects dimensions outside 1..65535", () => {
    expect(parseImageDimensions(png(0, 10), "image/png")).toBeNull()
    expect(parseImageDimensions(png(70000, 10), "image/png")).toBeNull()
  })

  it("returns null for truncated headers and non-images", () => {
    expect(parseImageDimensions(png(10, 10).subarray(0, 18), "image/png")).toBeNull()
    expect(parseImageDimensions(jpeg(10, 10).subarray(0, 30), "image/jpeg")).toBeNull()
    expect(parseImageDimensions(bytesOf("%PDF-1.7"), "application/pdf")).toBeNull()
  })
})

describe("fileServingPolicy", () => {
  it.each(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "video/mp4", "audio/mpeg"])(
    "serves %s inline in a sandbox",
    (mimeType) => {
      const policy = fileServingPolicy(mimeType)
      expect(policy.disposition).toBe("inline")
      expect(policy.headers["Content-Security-Policy"]).toBe(SANDBOX_CSP)
      expect(policy.headers["X-Content-Type-Options"]).toBe("nosniff")
      expect(policy.headers["Cache-Control"]).toBe("private, max-age=31536000, immutable")
    }
  )

  it("serves PDFs inline without a sandbox on an isolated files origin", () => {
    const policy = fileServingPolicy("application/pdf", { isolatedOrigin: true })
    expect(policy.disposition).toBe("inline")
    expect(policy.headers["Content-Type"]).toBe("application/pdf")
    expect(policy.headers["Content-Security-Policy"]).toBe(PDF_CSP)
  })

  it("downloads PDFs on an isolated files origin when asked", () => {
    const policy = fileServingPolicy("application/pdf", {
      isolatedOrigin: true,
      download: true,
      filename: "plan.pdf",
    })
    expect(policy.disposition).toBe("attachment")
    expect(policy.headers["Content-Type"]).toBe("application/pdf")
    expect(policy.headers["Content-Disposition"]).toBe(
      `attachment; filename="plan.pdf"; filename*=UTF-8''plan.pdf`
    )
    expect(policy.headers["Content-Security-Policy"]).toBe(PDF_CSP)
  })

  it.each([undefined, false])(
    "fails closed for PDFs when isolatedOrigin is %s",
    (isolatedOrigin) => {
      const policy = fileServingPolicy("application/pdf", {
        filename: "plan.pdf",
        ...(isolatedOrigin !== undefined && { isolatedOrigin }),
      })
      expect(policy.disposition).toBe("attachment")
      expect(policy.headers["Content-Type"]).toBe("application/octet-stream")
      expect(policy.headers["Content-Disposition"]).toMatch(/^attachment; /)
      expect(policy.headers["Content-Security-Policy"]).toBe(SANDBOX_CSP)
    }
  )

  it.each([
    "image/svg+xml",
    "text/html",
    "application/javascript",
    "text/javascript",
    "text/css",
    "audio/ogg",
    "application/octet-stream",
  ])("forces %s to download as an opaque octet stream in a sandbox", (mimeType) => {
    const policy = fileServingPolicy(mimeType, { filename: "file" })
    expect(policy.disposition).toBe("attachment")
    expect(policy.headers["Content-Type"]).toBe("application/octet-stream")
    expect(policy.headers["Content-Disposition"]).toMatch(/^attachment; /)
    expect(policy.headers["Content-Security-Policy"]).toBe(SANDBOX_CSP)
    expect(policy.headers["X-Content-Type-Options"]).toBe("nosniff")
  })

  it.each([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
    "audio/mpeg",
    "audio/mp4",
    "audio/webm",
    "video/mp4",
    "video/webm",
  ])("keeps the inline type %s, even on download", (mimeType) => {
    expect(fileServingPolicy(mimeType).headers["Content-Type"]).toBe(mimeType)
    expect(fileServingPolicy(mimeType, { download: true }).headers["Content-Type"]).toBe(mimeType)
  })

  it("downloads any type when asked", () => {
    expect(fileServingPolicy("image/png", { download: true }).disposition).toBe("attachment")
    expect(
      fileServingPolicy("image/png", { download: true, filename: "photo.png" }).headers[
        "Content-Disposition"
      ]
    ).toBe(`attachment; filename="photo.png"; filename*=UTF-8''photo.png`)
  })

  it("encodes filenames with an ASCII fallback and RFC 5987", () => {
    const { headers } = fileServingPolicy("image/png", { filename: 'Résumé "final" (1).png' })
    expect(headers["Content-Disposition"]).toBe(
      `inline; filename="Resume \\"final\\" (1).png"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22%20%281%29.png`
    )
  })

  it("strips control characters from the filename", () => {
    const { headers } = fileServingPolicy("image/png", { filename: "a\r\nb.png" })
    expect(headers["Content-Disposition"]).toBe(`inline; filename="ab.png"; filename*=UTF-8''ab.png`)
  })
})

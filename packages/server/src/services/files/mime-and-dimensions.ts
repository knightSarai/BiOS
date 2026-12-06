export const SNIFF_BYTES = 4096

export const OCTET_STREAM = "application/octet-stream"

export const SAFE_INLINE_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
] as const

export const SAFE_INLINE_MEDIA_TYPES = [
  "audio/mpeg",
  "audio/mp4",
  "audio/webm",
  "video/mp4",
  "video/webm",
] as const

const PDF = "application/pdf"

const SAFE_INLINE_TYPES: ReadonlySet<string> = new Set([
  ...SAFE_INLINE_IMAGE_TYPES,
  ...SAFE_INLINE_MEDIA_TYPES,
  PDF,
])

// Types that only magic bytes may produce: a declared one alone never earns inline serving.
const SNIFF_ONLY_TYPES: ReadonlySet<string> = new Set([
  ...SAFE_INLINE_TYPES,
  "audio/ogg",
  "audio/wav",
])

const ZIP_CONTAINER_TYPE = /^application\/(vnd\.[a-z0-9.+-]+|epub\+zip|java-archive)$/

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/

export const normalizeMimeType = (value: string | undefined): string | null => {
  if (!value) return null
  const [essence] = value.split(";")
  const normalized = (essence ?? "").trim().toLowerCase()
  return MIME_PATTERN.test(normalized) ? normalized : null
}

const matches = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  bytes.length >= offset + signature.length &&
  signature.every((byte, index) => bytes[offset + index] === byte)

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  bytes.length < end ? "" : String.fromCharCode(...bytes.subarray(start, end))

const latin1 = (bytes: Uint8Array) => {
  let text = ""
  for (const byte of bytes.subarray(0, SNIFF_BYTES)) text += String.fromCharCode(byte)
  return text
}

const AUDIO_MP4_BRANDS = new Set(["M4A ", "M4B ", "M4P "])
const AVIF_BRANDS = new Set(["avif", "avis"])
const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "mif1", "msf1"])
const VIDEO_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "dash",
  "M4V ",
  "M4VH",
  "M4VP",
  "mmp4",
  "f4v ",
])

const sniffIsoMedia = (bytes: Uint8Array): string | null => {
  if (ascii(bytes, 4, 8) !== "ftyp") return null
  const major = ascii(bytes, 8, 12)
  const boxSize = Math.min(
    bytes.length,
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  )
  const compatible: string[] = []
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    compatible.push(ascii(bytes, offset, offset + 4))
  }
  const brands = [major, ...compatible]
  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return "image/avif"
  if (AUDIO_MP4_BRANDS.has(major)) return "audio/mp4"
  if (major === "qt  ") return "video/quicktime"
  if (HEIF_BRANDS.has(major)) return "image/heic"
  if (VIDEO_MP4_BRANDS.has(major)) return "video/mp4"
  return null
}

const isMp3FrameSync = (bytes: Uint8Array) =>
  bytes.length >= 2 && bytes[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2].includes(bytes[1]!)

const sniffBinary = (bytes: Uint8Array, declared: string | null): string | null => {
  if (matches(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (matches(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg"
  const gifHeader = ascii(bytes, 0, 6)
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif"
  if (ascii(bytes, 0, 4) === "RIFF") {
    const form = ascii(bytes, 8, 12)
    if (form === "WEBP") return "image/webp"
    if (form === "WAVE") return "audio/wav"
  }
  if (ascii(bytes, 0, 5) === "%PDF-") return PDF
  const isoMedia = sniffIsoMedia(bytes)
  if (isoMedia) return isoMedia
  if (matches(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    if (!latin1(bytes).includes("webm")) return "video/x-matroska"
    return declared === "audio/webm" ? "audio/webm" : "video/webm"
  }
  if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg"
  if (ascii(bytes, 0, 3) === "ID3" || isMp3FrameSync(bytes)) return "audio/mpeg"
  if (
    matches(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    matches(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    matches(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return declared && ZIP_CONTAINER_TYPE.test(declared) ? declared : "application/zip"
  }
  if (matches(bytes, [0x1f, 0x8b])) return "application/gzip"
  return null
}

const sniffActiveText = (bytes: Uint8Array): string | null => {
  const text = latin1(bytes)
    .replace(/^(\xef\xbb\xbf|\xfe\xff|\xff\xfe)/, "")
    .replace(/\0/g, "")
    .toLowerCase()
  const head = text.trimStart()
  if (text.includes("<svg")) return "image/svg+xml"
  if (
    head.startsWith("<!doctype html") ||
    text.includes("<html") ||
    text.includes("<script") ||
    text.includes("<iframe") ||
    text.includes("<body")
  ) {
    return "text/html"
  }
  if (head.startsWith("<?xml")) return "application/xml"
  return null
}

export const sniffMimeFromBytes = (bytes: Uint8Array, declaredMimeType?: string): string => {
  const declared = normalizeMimeType(declaredMimeType)
  const binary = sniffBinary(bytes, declared)
  if (binary) return binary
  const active = sniffActiveText(bytes)
  if (active) return active
  if (!declared || SNIFF_ONLY_TYPES.has(declared)) return OCTET_STREAM
  return declared
}

export const MAX_IMAGE_DIMENSION = 65535

export type ImageDimensions = { width: number; height: number }

const withinBounds = ({ width, height }: ImageDimensions): ImageDimensions | null =>
  Number.isInteger(width) &&
  Number.isInteger(height) &&
  width >= 1 &&
  height >= 1 &&
  width <= MAX_IMAGE_DIMENSION &&
  height <= MAX_IMAGE_DIMENSION
    ? { width, height }
    : null

const sides = (width: number, height: number): ImageDimensions => ({ width, height })

const u16be = (bytes: Uint8Array, offset: number) => (bytes[offset]! << 8) | bytes[offset + 1]!
const u16le = (bytes: Uint8Array, offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8)
const u24le = (bytes: Uint8Array, offset: number) =>
  bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
const u32be = (bytes: Uint8Array, offset: number) =>
  ((bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!) >>>
  0

const pngDimensions = (bytes: Uint8Array) => {
  if (bytes.length < 24 || ascii(bytes, 12, 16) !== "IHDR") return null
  return sides(u32be(bytes, 16), u32be(bytes, 20))
}

const gifDimensions = (bytes: Uint8Array) => {
  if (bytes.length < 10) return null
  return sides(u16le(bytes, 6), u16le(bytes, 8))
}

const webpDimensions = (bytes: Uint8Array) => {
  const chunk = ascii(bytes, 12, 16)
  if (chunk === "VP8 ") {
    if (bytes.length < 30 || !matches(bytes, [0x9d, 0x01, 0x2a], 23)) return null
    return sides(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff)
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null
    const b0 = bytes[21]!
    const b1 = bytes[22]!
    const b2 = bytes[23]!
    const b3 = bytes[24]!
    return sides(
      1 + (((b1 & 0x3f) << 8) | b0),
      1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
    )
  }
  if (chunk === "VP8X") {
    if (bytes.length < 30) return null
    return sides(1 + u24le(bytes, 24), 1 + u24le(bytes, 27))
  }
  return null
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])
const JPEG_STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8])

const u32le = (bytes: Uint8Array, offset: number) =>
  (bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)) >>>
  0

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]
const EXIF_ORIENTATION_TAG = 0x0112
const EXIF_SHORT_TYPE = 3
const IFD_ENTRY_BYTES = 12

// Reads IFD0's Orientation tag from an APP1 segment; every read stays inside [start, end).
const exifOrientation = (bytes: Uint8Array, start: number, end: number): number | null => {
  if (start + EXIF_HEADER.length + 8 > end || !matches(bytes, EXIF_HEADER, start)) return null
  const tiff = start + EXIF_HEADER.length
  const order = u16be(bytes, tiff)
  if (order !== 0x4949 && order !== 0x4d4d) return null
  const littleEndian = order === 0x4949
  const u16 = (offset: number) => (littleEndian ? u16le(bytes, offset) : u16be(bytes, offset))
  const u32 = (offset: number) => (littleEndian ? u32le(bytes, offset) : u32be(bytes, offset))
  if (u16(tiff + 2) !== 42) return null
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return null
  const entries = u16(ifd)
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * IFD_ENTRY_BYTES
    if (entry + IFD_ENTRY_BYTES > end) return null
    if (u16(entry) !== EXIF_ORIENTATION_TAG) continue
    if (u16(entry + 2) !== EXIF_SHORT_TYPE || u32(entry + 4) !== 1) return null
    return u16(entry + 8)
  }
  return null
}

// Orientations 5 to 8 rotate by a quarter turn, so browsers draw the image with its sides swapped.
const swapsSides = (orientation: number | null) =>
  orientation !== null && orientation >= 5 && orientation <= 8

const jpegDimensions = (bytes: Uint8Array) => {
  let offset = 2
  let orientation: number | null = null
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    let marker = bytes[offset + 1]!
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]!
    }
    offset += 2
    if (marker === 0xd9 || marker === 0xda) return null
    if (JPEG_STANDALONE_MARKERS.has(marker)) continue
    if (offset + 2 > bytes.length) return null
    const length = u16be(bytes, offset)
    if (length < 2) return null
    if (marker === 0xe1 && orientation === null) {
      orientation = exifOrientation(bytes, offset + 2, Math.min(offset + length, bytes.length))
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (offset + 7 > bytes.length) return null
      const width = u16be(bytes, offset + 5)
      const height = u16be(bytes, offset + 3)
      return swapsSides(orientation) ? sides(height, width) : sides(width, height)
    }
    offset += length
  }
  return null
}

const AVIF_CONTAINERS: Record<string, number> = { meta: 4, iprp: 0, ipco: 0 }

const findIspe = (bytes: Uint8Array, start: number, end: number): ImageDimensions | null => {
  let offset = start
  while (offset + 8 <= end) {
    let size = u32be(bytes, offset)
    const type = ascii(bytes, offset + 4, offset + 8)
    let header = 8
    if (size === 1) {
      if (offset + 16 > end) return null
      const high = u32be(bytes, offset + 8)
      if (high !== 0) return null
      size = u32be(bytes, offset + 12)
      header = 16
    } else if (size === 0) {
      size = end - offset
    }
    if (size < header) return null
    const boxEnd = Math.min(offset + size, end)
    if (type === "ispe") {
      if (offset + header + 12 > end) return null
      return sides(
        u32be(bytes, offset + header + 4),
        u32be(bytes, offset + header + 8)
      )
    }
    const skip = AVIF_CONTAINERS[type]
    if (skip !== undefined) {
      const found = findIspe(bytes, offset + header + skip, boxEnd)
      if (found) return found
    }
    offset += size
  }
  return null
}

const avifDimensions = (bytes: Uint8Array) =>
  findIspe(bytes, 0, Math.min(bytes.length, SNIFF_BYTES))

// What the header declares, however large; parseImageDimensions keeps only sizes the app stores.
export const readImageDimensions = (
  bytes: Uint8Array,
  mimeType: string
): ImageDimensions | null => {
  switch (mimeType) {
    case "image/png":
      return pngDimensions(bytes)
    case "image/gif":
      return gifDimensions(bytes)
    case "image/webp":
      return webpDimensions(bytes)
    case "image/jpeg":
      return jpegDimensions(bytes)
    case "image/avif":
      return avifDimensions(bytes)
    default:
      return null
  }
}

export const parseImageDimensions = (
  bytes: Uint8Array,
  mimeType: string
): ImageDimensions | null => {
  const declared = readImageDimensions(bytes, mimeType)
  return declared === null ? null : withinBounds(declared)
}

export const SANDBOX_CSP = "default-src 'none'; sandbox"
export const PDF_CSP = "default-src 'none'; object-src 'self'"
// Bytes behind a login must not outlive sign-out, an account switch or a GC purge in any cache.
export const FILE_CACHE_CONTROL = "private, no-store"

export type FileDisposition = "inline" | "attachment"

const asciiFallbackFilename = (filename: string) =>
  filename
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/[\\"]/g, (character) => `\\${character}`)

const rfc5987 = (value: string) =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )

export const contentDisposition = (disposition: FileDisposition, filename?: string) => {
  const cleaned = filename?.replace(/\p{Cc}/gu, "").trim()
  if (!cleaned) return disposition
  return `${disposition}; filename="${asciiFallbackFilename(cleaned)}"; filename*=UTF-8''${rfc5987(cleaned)}`
}

// A PDF viewer runs with the page's origin, so a PDF opens inline only from an origin that
// holds nothing but files; anywhere else it downloads under a sandbox.
export const fileServingPolicy = (
  mimeType: string,
  options: { download?: boolean; filename?: string; isolatedOrigin?: boolean } = {}
) => {
  const normalized = normalizeMimeType(mimeType) ?? OCTET_STREAM
  const isPdf = normalized === PDF
  const inlineAllowed =
    SAFE_INLINE_TYPES.has(normalized) && (!isPdf || options.isolatedOrigin === true)
  const disposition: FileDisposition =
    inlineAllowed && options.download !== true ? "inline" : "attachment"
  const csp = isPdf && disposition === "inline" ? PDF_CSP : SANDBOX_CSP
  return {
    disposition,
    headers: {
      // A declared text/javascript or text/css would otherwise be a valid same-origin script or stylesheet.
      "Content-Type": SAFE_INLINE_TYPES.has(normalized) ? normalized : OCTET_STREAM,
      "Content-Disposition": contentDisposition(disposition, options.filename),
      "Content-Security-Policy": csp,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": FILE_CACHE_CONTROL,
    },
  }
}

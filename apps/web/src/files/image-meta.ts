import {
  MAX_IMAGE_DIMENSION,
  readImageDimensions,
  SNIFF_BYTES,
  type ImageDimensions,
} from "@knight-os/server/files/mime-and-dimensions"
import { rgbaToThumbHash, thumbHashToDataURL } from "thumbhash"

type ImageMeta = {
  width: number
  height: number
  thumbhash: string | undefined
}

const THUMBHASH_MAX_SIDE = 100
// A decoded bitmap costs four bytes a pixel, so a small file of huge dimensions can still
// exhaust the tab's memory; those keep their header size and skip the thumbhash.
const MAX_DECODE_PIXELS = 64_000_000
// Without a readable header the pixel count is unknown, so only modest files get decoded.
const MAX_BLIND_DECODE_BYTES = 20 * 1024 * 1024
const SIZE_UNITS = ["B", "KB", "MB", "GB"] as const

const INLINE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
])

const isInlineImageMime = (mimeType: string) =>
  INLINE_IMAGE_MIME_TYPES.has(mimeType.trim().toLowerCase())

const formatFileSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit++
  }
  const rounded =
    unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${SIZE_UNITS[unit]}`
}

const bytesToBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))

const base64ToBytes = (value: string) => {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/")
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
}

const thumbhashToDataUrl = (thumbhash: string | null | undefined) => {
  if (!thumbhash) return null
  try {
    return thumbHashToDataURL(base64ToBytes(thumbhash))
  } catch {
    return null
  }
}

const thumbhashOf = (bitmap: ImageBitmap) => {
  const scale = Math.min(
    1,
    THUMBHASH_MAX_SIDE / Math.max(bitmap.width, bitmap.height)
  )
  const width = Math.max(1, Math.round(bitmap.width * scale))
  const height = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext("2d")
  if (!context) return undefined
  context.drawImage(bitmap, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, width, height)
  return bytesToBase64(rgbaToThumbHash(width, height, pixels.data))
}

// Someone else's upload arrives with only its stored size, so the same budget decides whether
// the browser may fetch and draw it inline; unknown dimensions leave the browser to try.
const isPreviewableImageSize = (width: number | null, height: number | null) =>
  width === null ||
  height === null ||
  (width <= MAX_IMAGE_DIMENSION &&
    height <= MAX_IMAGE_DIMENSION &&
    width * height <= MAX_DECODE_PIXELS)

type DecodePlan = "decode" | "header-only" | "skip"

// "decode" is the only plan under which the browser may draw the file, preview included.
const decodePlanOf = (
  header: ImageDimensions | null,
  sizeBytes: number
): DecodePlan => {
  if (header) {
    if (header.width > MAX_IMAGE_DIMENSION || header.height > MAX_IMAGE_DIMENSION) return "skip"
    return header.width * header.height > MAX_DECODE_PIXELS
      ? "header-only"
      : "decode"
  }
  return sizeBytes > MAX_BLIND_DECODE_BYTES ? "skip" : "decode"
}

const headerDimensionsOf = async (file: File) => {
  try {
    const bytes = new Uint8Array(
      await file.slice(0, SNIFF_BYTES).arrayBuffer()
    )
    return readImageDimensions(bytes, file.type.trim().toLowerCase())
  } catch {
    return null
  }
}

type ImageInspection = {
  header: ImageDimensions | null
  plan: DecodePlan
}

const inspectImage = async (file: File): Promise<ImageInspection | null> => {
  if (!isInlineImageMime(file.type)) return null
  const header = await headerDimensionsOf(file)
  return { header, plan: decodePlanOf(header, file.size) }
}

// Metadata only improves the placeholder, so a file the browser can't decode still uploads.
const extractImageMeta = async (
  file: File,
  inspection: ImageInspection | null
): Promise<ImageMeta | null> => {
  if (!inspection || inspection.plan === "skip") return null
  const { header, plan } = inspection
  if (plan === "header-only" && header) {
    return { width: header.width, height: header.height, thumbhash: undefined }
  }
  let bitmap: ImageBitmap | null = null
  try {
    // The bitmap applies EXIF orientation, as the header reading does, so the two agree.
    bitmap = await createImageBitmap(file)
    const width = header?.width ?? bitmap.width
    const height = header?.height ?? bitmap.height
    if (width < 1 || height < 1) return null
    let thumbhash: string | undefined
    try {
      thumbhash = thumbhashOf(bitmap)
    } catch {
      thumbhash = undefined
    }
    return { width, height, thumbhash }
  } catch {
    return null
  } finally {
    bitmap?.close()
  }
}

export {
  decodePlanOf,
  extractImageMeta,
  inspectImage,
  formatFileSize,
  isInlineImageMime,
  isPreviewableImageSize,
  thumbhashToDataUrl,
}
export type { ImageInspection, ImageMeta }

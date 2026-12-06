import { rgbaToThumbHash, thumbHashToDataURL } from "thumbhash"

type ImageMeta = {
  width: number
  height: number
  thumbhash: string | undefined
}

const THUMBHASH_MAX_SIDE = 100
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

// Metadata only improves the placeholder, so a file the browser can't decode still uploads.
const extractImageMeta = async (file: File): Promise<ImageMeta | null> => {
  if (!isInlineImageMime(file.type)) return null
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file)
    const { width, height } = bitmap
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
  extractImageMeta,
  formatFileSize,
  isInlineImageMime,
  thumbhashToDataUrl,
}
export type { ImageMeta }

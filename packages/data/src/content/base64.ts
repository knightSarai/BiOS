import { BadRequestError } from "@knight-os/core/errors"

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const VALUE_OF = new Map(Array.from(ALPHABET, (char, value) => [char, value]))

export const bytesToBase64 = (bytes: Uint8Array) => {
  let encoded = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    encoded += ALPHABET[a >> 2]
    encoded += ALPHABET[((a & 0x03) << 4) | ((b ?? 0) >> 4)]
    encoded += b === undefined ? "=" : ALPHABET[((b & 0x0f) << 2) | ((c ?? 0) >> 6)]
    encoded += c === undefined ? "=" : ALPHABET[c & 0x3f]
  }
  return encoded
}

export const base64ToBytes = (encoded: string) => {
  if (!CANONICAL.test(encoded)) throw new BadRequestError("Invalid base64.")
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0
  const bytes = new Uint8Array((encoded.length / 4) * 3 - padding)
  let index = 0
  for (let i = 0; i < encoded.length; i += 4) {
    const quad = encoded.slice(i, i + 4)
    const v0 = VALUE_OF.get(quad[0]!) ?? 0
    const v1 = VALUE_OF.get(quad[1]!) ?? 0
    const v2 = VALUE_OF.get(quad[2]!) ?? 0
    const v3 = VALUE_OF.get(quad[3]!) ?? 0
    const bits = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    bytes[index++] = (bits >> 16) & 0xff
    if (quad[2] !== "=") bytes[index++] = (bits >> 8) & 0xff
    if (quad[3] !== "=") bytes[index++] = bits & 0xff
  }
  return bytes
}

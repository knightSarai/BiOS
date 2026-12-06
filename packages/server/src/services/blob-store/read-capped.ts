import { BlobTooLargeError } from "./types"

export const readCapped = async (
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onExceed: "truncate" | "throw"
): Promise<Uint8Array> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes || onExceed === "throw") {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.length > maxBytes) {
        if (onExceed === "throw") throw new BlobTooLargeError(maxBytes)
        chunks.push(value.subarray(0, maxBytes - total))
        total = maxBytes
        break
      }
      chunks.push(value)
      total += value.length
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

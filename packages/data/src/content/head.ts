const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0")

// cyrb128: a 128-bit non-cryptographic hash that runs on every JS runtime.
const cyrb128 = (input: string) => {
  let h1 = 1779033703
  let h2 = 3144134277
  let h3 = 1013904242
  let h4 = 2773480762
  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i)
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067)
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233)
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213)
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179)
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067)
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233)
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213)
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179)
  h1 ^= h2 ^ h3 ^ h4
  h2 ^= h1
  h3 ^= h1
  h4 ^= h1
  return `${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`
}

// Changes whenever the set of stored rows changes, whatever order they came in.
export const computeContentHead = (rowIds: readonly string[]) => {
  if (rowIds.length === 0) return ""
  const canonical = [...new Set(rowIds)]
    .sort()
    .map((id) => `${id.length}:${id}`)
    .join("")
  return cyrb128(canonical)
}

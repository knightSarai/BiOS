const withSortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withSortedKeys)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, withSortedKeys(entry)])
  )
}

export const canonicalJson = (value: unknown) => JSON.stringify(withSortedKeys(value))

export const sameCanonicalJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)

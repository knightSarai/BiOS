const SAFE_SCHEME = /^(https?|mailto|tel):/i
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i
// Browsers drop these before reading a scheme, so " java\tscript:" still runs as javascript:.
const IGNORED_BY_URL_PARSER = /[\p{Cc}\s]/gu

const isSafeHref = (href: string) => {
  const scheme = href.replace(IGNORED_BY_URL_PARSER, "")
  return SAFE_SCHEME.test(scheme) || !ANY_SCHEME.test(scheme)
}

const normalizeHref = (raw: string) => {
  const value = raw.trim()
  if (!value) return ""
  if (value.startsWith("/") || value.startsWith("#")) return value
  if (ANY_SCHEME.test(value)) return isSafeHref(value) ? value : ""
  return `https://${value}`
}

export { isSafeHref, normalizeHref }

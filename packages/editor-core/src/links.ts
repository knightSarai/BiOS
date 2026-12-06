const SAFE_SCHEME = /^(https?|mailto|tel):/i
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const URL_TAB_OR_NEWLINE = /[\t\n\r]/g

const isC0ControlOrSpace = (value: string, index: number) =>
  value.charCodeAt(index) <= 0x20

// Mirrors the WHATWG URL parser preamble so the scheme we test is the one a browser would follow.
const asBrowserReadsIt = (href: string) => {
  let start = 0
  let end = href.length
  while (start < end && isC0ControlOrSpace(href, start)) start++
  while (end > start && isC0ControlOrSpace(href, end - 1)) end--
  return href.slice(start, end).replace(URL_TAB_OR_NEWLINE, "")
}

const isSafeHref = (href: string) => {
  const parsed = asBrowserReadsIt(href)
  return SAFE_SCHEME.test(parsed) || !ANY_SCHEME.test(parsed)
}

const normalizeHref = (raw: string) => {
  const value = raw.trim()
  if (!value) return ""
  if (value.startsWith("/") || value.startsWith("#")) return value
  if (ANY_SCHEME.test(value)) return isSafeHref(value) ? value : ""
  return `https://${value}`
}

export { isSafeHref, normalizeHref }

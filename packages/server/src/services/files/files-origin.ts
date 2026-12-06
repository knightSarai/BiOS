export const DEFAULT_FILES_PORT = 3001

export const resolveFilesPort = (env: { FILES_PORT?: string } = process.env) => {
  const raw = env.FILES_PORT?.trim()
  if (!raw) return DEFAULT_FILES_PORT
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`FILES_PORT must be a port number between 1 and 65535: ${raw}`)
  }
  return parsed
}

type FilesBaseUrlEnv = {
  FILES_BASE_URL?: string
  FILES_PORT?: string
  APP_ORIGIN?: string
  BETTER_AUTH_URL?: string
  NODE_ENV?: string
}

const parseHttpUrl = (name: string, value: string) => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL: ${value}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must be an absolute http(s) URL: ${value}`)
  }
  return url
}

// Files must never share the app's origin: an inline PDF or any served byte would run with the app's cookies.
export const resolveFilesBaseUrl = (env: FilesBaseUrlEnv = process.env): string => {
  const raw = env.FILES_BASE_URL?.trim().replace(/\/+$/, "")
  const production = env.NODE_ENV === "production"

  if (!raw) {
    if (production) {
      throw new Error(
        "FILES_BASE_URL is required in production and must point at the separate files origin (for example https://uploads.<yourdomain>)"
      )
    }
    return `http://uploads.bios.localhost:${resolveFilesPort(env)}`
  }

  const url = parseHttpUrl("FILES_BASE_URL", raw)
  const appUrl = env.APP_ORIGIN?.trim() || env.BETTER_AUTH_URL?.trim()
  if (production && appUrl && url.origin === parseHttpUrl("APP_ORIGIN", appUrl).origin) {
    throw new Error(
      `FILES_BASE_URL must be a different origin from the app (${url.origin}); serve files from a dedicated host such as uploads.<yourdomain>`
    )
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "")
}

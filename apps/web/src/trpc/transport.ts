import { createServerFn } from "@tanstack/react-start"
import { getRequestHeaders, getRequestUrl } from "@tanstack/react-start/server"

const fallbackOrigin = () =>
  `http://localhost:${process.env.PORT ?? process.env.VITE_DEV_SERVER_PORT ?? "3000"}`

export function getBaseUrl() {
  if (typeof window !== "undefined") return ""
  return fallbackOrigin()
}

const getHeaders = createServerFn({ method: "GET" }).handler(() =>
  Object.fromEntries(getRequestHeaders())
)

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// A local request (a dev server on any port) is answered by the server it reached. Any other
// Host is a public name behind a proxy, which a loopback call must not go out through, so
// those keep the configured port.
const getRequestOrigin = createServerFn({ method: "GET" }).handler(() => {
  try {
    const url = getRequestUrl({ xForwardedHost: false, xForwardedProto: false })
    return LOOPBACK_HOSTS.has(url.hostname) ? url.origin : fallbackOrigin()
  } catch {
    return fallbackOrigin()
  }
})

export async function forwardRequestHeaders() {
  if (typeof window !== "undefined") return {}
  return await getHeaders()
}

// tRPC links take a fixed URL, so during SSR each call is re-pointed at the server rendering
// the page; a dev server started on another port then still calls itself.
export const requestOriginFetch: typeof fetch = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : input)
  const origin = new URL(await getRequestOrigin())
  target.protocol = origin.protocol
  target.host = origin.host
  return input instanceof Request ? fetch(new Request(target, input)) : fetch(target, init)
}

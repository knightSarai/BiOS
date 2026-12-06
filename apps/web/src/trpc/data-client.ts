import type { DataRouter } from "@knight-os/data/router"
import { createTRPCClient, httpBatchStreamLink } from "@trpc/client"
import { isNetworkError, markOffline, markOnline } from "@/data/connection"
import { forwardRequestHeaders, getBaseUrl, requestOriginFetch } from "./transport"

// Any HTTP response, even an error status, proves the server is reachable.
export const connectionTrackingFetch: typeof fetch = async (input, init) => {
  try {
    const response = await fetch(input, init)
    markOnline()
    return response
  } catch (error) {
    if (isNetworkError(error)) markOffline()
    throw error
  }
}

export const dataClient = createTRPCClient<DataRouter>({
  links: [
    httpBatchStreamLink({
      url: `${getBaseUrl()}/api/data`,
      headers: forwardRequestHeaders,
      fetch: typeof window === "undefined" ? requestOriginFetch : connectionTrackingFetch,
    }),
  ],
})

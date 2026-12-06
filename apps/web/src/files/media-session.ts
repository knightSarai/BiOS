import type { AppRouter } from "@knight-os/server/trpc"
import { queryOptions, useQuery } from "@tanstack/react-query"
import type { TRPCClient } from "@trpc/client"
import { trpcClient } from "@/trpc/client"

const REFRESH_MS = 20 * 60_000

export class MediaCookieExchangeError extends Error {
  constructor(status: number) {
    super(`The files host refused the media cookie (${status})`)
    this.name = "MediaCookieExchangeError"
  }
}

const isSeparateOrigin = (filesBaseUrl: string) =>
  new URL(filesBaseUrl).origin !== globalThis.location?.origin

export const mediaSessionQueryOptions = (client: TRPCClient<AppRouter>) =>
  queryOptions({
    queryKey: ["files", "media-session"],
    queryFn: async () => {
      const result = await client.files.mintMediaToken.mutate()
      if (result.filesBaseUrl !== null && isSeparateOrigin(result.filesBaseUrl)) {
        const response = await fetch(`${result.filesBaseUrl}/auth/cookie`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: result.token }),
        })
        if (!response.ok) throw new MediaCookieExchangeError(response.status)
      }
      return { filesBaseUrl: result.filesBaseUrl, expiresAt: result.expiresAt }
    },
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
    // A hidden tab still needs a live cookie when it comes back; tokens last 30 minutes.
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
  })

export const useMediaSession = () => useQuery(mediaSessionQueryOptions(trpcClient))

// Undefined until the first mint lands; null means files are served from this origin.
export const useFilesBaseUrl = () => useMediaSession().data?.filesBaseUrl

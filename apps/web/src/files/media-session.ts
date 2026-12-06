import type { AppRouter } from "@knight-os/server/trpc"
import {
  queryOptions,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query"
import type { TRPCClient } from "@trpc/client"
import type { inferRouterOutputs } from "@trpc/server"
import { dataKeys } from "@/data/keys"
import { trpcClient } from "@/trpc/client"

// Tokens last 30 minutes; a refresh at 20 leaves room for a slow network.
const REFRESH_MS = 20 * 60_000

// A stalled files host must never hold up sign-out; a cookie it misses still expires with its token.
export const CLEAR_COOKIE_TIMEOUT_MS = 2_000

export class MediaCookieExchangeError extends Error {
  constructor(status: number) {
    super(`The files host refused the media cookie (${status})`)
    this.name = "MediaCookieExchangeError"
  }
}

type MediaSession = Pick<
  inferRouterOutputs<AppRouter>["files"]["mintMediaToken"],
  "filesBaseUrl" | "expiresAt"
>

export class MediaSessionSignedOutError extends Error {
  constructor() {
    super("Signing out; no media cookie is minted")
    this.name = "MediaSessionSignedOutError"
  }
}

// Set once sign-out starts, so no focus or interval refetch puts a fresh cookie back while the
// session is ending; a failed sign-out clears it again through resumeMediaSession.
let signingOut = false

// One token for the whole browser session names every workspace of the member, so every tab and
// workspace shares one cookie, set on the files origin.
export const mediaSessionQueryOptions = (client: TRPCClient<AppRouter>) =>
  queryOptions({
    queryKey: dataKeys.mediaSession(),
    queryFn: async ({ signal, client: queryClient, queryKey }): Promise<MediaSession> => {
      // An interval tick armed before sign-out still fires, since enabled only stops new ones. It
      // keeps what's cached instead of minting, so nothing re-sets the cookie being cleared and
      // no error toast or retry follows; a failed sign-out's resume fetches afresh.
      const held = () => {
        const cached = queryClient.getQueryData<MediaSession>(queryKey)
        if (cached) return cached
        throw new MediaSessionSignedOutError()
      }
      if (signingOut) return held()
      const result = await client.files.mintMediaToken.mutate(undefined, { signal })
      if (signingOut) return held()
      const response = await fetch(`${result.filesBaseUrl}/auth/cookie`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: result.token }),
        signal,
      })
      if (!response.ok) throw new MediaCookieExchangeError(response.status)
      return { filesBaseUrl: result.filesBaseUrl, expiresAt: result.expiresAt }
    },
    enabled: () => !signingOut,
    retry: (failureCount, error) =>
      !(error instanceof MediaSessionSignedOutError) && failureCount < 3,
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
    // A hidden tab still needs a live cookie when it comes back.
    refetchIntervalInBackground: true,
    // Timers stall while a laptop sleeps; coming back to the tab re-mints a stale session.
    refetchOnWindowFocus: true,
  })

export const useMediaSession = () => useQuery(mediaSessionQueryOptions(trpcClient))

// Undefined until the first mint and cookie exchange land; the files host refuses images before that.
export const useFilesBaseUrl = () => useMediaSession().data?.filesBaseUrl

// Every image that fails at once waits on the one refresh already running, rather than
// cancelling it and racing its cookie.
export const refreshMediaSession = (queryClient: QueryClient) =>
  queryClient.refetchQueries({ queryKey: dataKeys.mediaSession() }, { cancelRefetch: false })

// Best effort and bounded: sign-out runs alongside this rather than after it. The files host
// opens no session store, so a cookie this misses (no mint had landed, or the host stalled)
// lasts until its token expires. The query stays in the cache, so a failed sign-out can resume it.
export const clearMediaSession = async (queryClient: QueryClient) => {
  signingOut = true
  const filesBaseUrl = queryClient.getQueryData<MediaSession>(
    dataKeys.mediaSession()
  )?.filesBaseUrl
  await queryClient.cancelQueries({ queryKey: dataKeys.mediaSession() })
  if (!filesBaseUrl) return
  await fetch(`${filesBaseUrl}/auth/cookie`, {
    method: "DELETE",
    credentials: "include",
    signal: AbortSignal.timeout(CLEAR_COOKIE_TIMEOUT_MS),
  }).catch(() => undefined)
}

// A sign-out that failed leaves the user signed in, so images need their cookie again.
export const resumeMediaSession = (queryClient: QueryClient) => {
  signingOut = false
  return queryClient.invalidateQueries({ queryKey: dataKeys.mediaSession() })
}

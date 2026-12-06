import type { DataRouter } from "@knight-os/data/router"
import type { AppRouter } from "@knight-os/server/trpc"
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query"
import { createTRPCClient, httpBatchStreamLink } from "@trpc/client"
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query"
import superjson from "superjson"
import { toast } from "sonner"
import {
  getUserFacingErrorMessage,
  isTRPCClientError,
  isUnauthorizedError,
} from "@/lib/errors"
import { getAppRouter } from "@/lib/app-router"
import { isNetworkError, OFFLINE_ACTION_MESSAGE } from "@/data/connection"
import { dataClient } from "./data-client"
import { TRPCProvider } from "./react"
import { forwardRequestHeaders, getBaseUrl } from "./transport"

const OFFLINE_TOAST_ID = "offline-write"

const redirectToSignIn = (error: unknown) => {
  if (!isUnauthorizedError(error)) return false
  getAppRouter()?.navigate({ to: "/sign-in", reloadDocument: true })
  return true
}

function makeQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (typeof window === "undefined") return
        if (redirectToSignIn(error)) return
        // Offline shows once in the connection state; a refetch that can't reach the server
        // keeps showing what's cached.
        if (isNetworkError(error)) return
        if (query.state.data !== undefined) {
          toast.error(getUserFacingErrorMessage(error))
        }
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        if (typeof window === "undefined") return
        if (isNetworkError(error)) {
          // One toast however many writes failed together, even where the caller shows its own error.
          toast.error(OFFLINE_ACTION_MESSAGE, { id: OFFLINE_TOAST_ID })
          return
        }
        if (!isTRPCClientError(error)) return
        if (redirectToSignIn(error)) return
        if (mutation.options.meta?.suppressErrorToast) return
        toast.error(getUserFacingErrorMessage(error))
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000,
      },
      dehydrate: { serializeData: superjson.serialize },
      hydrate: { deserializeData: superjson.deserialize },
    },
  })
}

let browserQueryClient: QueryClient | undefined

export function getQueryClient() {
  if (typeof window === "undefined") return makeQueryClient()
  if (!browserQueryClient) browserQueryClient = makeQueryClient()
  return browserQueryClient
}

export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    httpBatchStreamLink({
      transformer: superjson,
      url: `${getBaseUrl()}/api/trpc`,
      headers: forwardRequestHeaders,
    }),
  ],
})

const trpcOptions = createTRPCOptionsProxy<AppRouter>({
  client: trpcClient,
  queryClient: getQueryClient(),
})

const dataOptions = createTRPCOptionsProxy<DataRouter>({
  client: dataClient,
  queryClient: getQueryClient(),
})

export function getContext() {
  return {
    queryClient: getQueryClient(),
    trpc: trpcOptions,
    data: dataOptions,
  }
}

export function Provider({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={getQueryClient()}>
      <TRPCProvider trpcClient={trpcClient} queryClient={getQueryClient()}>
        {children}
      </TRPCProvider>
    </QueryClientProvider>
  )
}

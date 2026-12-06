import {
  hashKey,
  partialMatchKey,
  QueryClient,
  useMutation,
  type QueryKey,
} from "@tanstack/react-query"

// One change to the cached queries under a prefix; every query under it holds the same shape.
type Patch = {
  queryKey: QueryKey
  apply: (queryClient: QueryClient) => void
}

type Pending = { patches: readonly Patch[] }

// What each cached query held before any change still in flight, and the changes in the order
// they were shown, so settling one leaves the others on screen.
type InFlight = {
  base: Map<string, readonly [QueryKey, unknown]>
  pending: Pending[]
  // Changes still waiting for the reads they cancel; nothing is read over their keys meanwhile.
  reserved: Pending[]
  // Reads a settled change asked for that would land on top of a change still on screen.
  deferredInvalidations: QueryKey[]
}

const inFlight = new WeakMap<QueryClient, InFlight>()

const inFlightOf = (queryClient: QueryClient) => {
  const existing = inFlight.get(queryClient)
  if (existing) return existing
  const created: InFlight = {
    base: new Map(),
    pending: [],
    reserved: [],
    deferredInvalidations: [],
  }
  inFlight.set(queryClient, created)
  return created
}

const patch = <T>(queryKey: QueryKey, update: (data: T) => T): Patch => ({
  queryKey,
  apply: (queryClient) => {
    queryClient.setQueriesData<T>({ queryKey }, (data) =>
      data === undefined ? data : update(data)
    )
  },
})

const touches = (pending: Pending, queryKey: QueryKey) =>
  pending.patches.some((change) => partialMatchKey(queryKey, change.queryKey))

// Refetching anything under either key would replace what the pending change shows.
const overlaps = (pending: Pending, queryKey: QueryKey) =>
  pending.patches.some(
    (change) =>
      partialMatchKey(queryKey, change.queryKey) ||
      partialMatchKey(change.queryKey, queryKey)
  )

const releaseIfIdle = (queryClient: QueryClient, state: InFlight) => {
  if (
    state.pending.length === 0 &&
    state.reserved.length === 0 &&
    state.deferredInvalidations.length === 0
  ) {
    inFlight.delete(queryClient)
  }
}

const replay = (queryClient: QueryClient, pending: readonly Pending[]) => {
  for (const each of pending) {
    for (const change of each.patches) change.apply(queryClient)
  }
}

const restoreBase = (queryClient: QueryClient, state: InFlight) => {
  for (const [queryKey, data] of state.base.values()) {
    queryClient.setQueryData(queryKey, data)
  }
}

const keepBaseFor = (state: InFlight) => {
  for (const [hash, [queryKey]] of state.base) {
    if (!state.pending.some((each) => touches(each, queryKey)))
      state.base.delete(hash)
  }
}

// A kept change becomes part of what the others go back to, worked out on a scratch cache so
// the one on screen isn't touched.
const commitToBase = (state: InFlight, kept: Pending) => {
  const scratch = new QueryClient()
  for (const [queryKey, data] of state.base.values())
    scratch.setQueryData(queryKey, data)
  replay(scratch, [kept])
  for (const [hash, [queryKey]] of state.base) {
    state.base.set(hash, [queryKey, scratch.getQueryData(queryKey)])
  }
  scratch.clear()
}

const settle = (queryClient: QueryClient, settled: Pending, kept: boolean) => {
  const state = inFlight.get(queryClient)
  if (!state?.pending.includes(settled)) return
  state.pending = state.pending.filter((each) => each !== settled)
  if (kept) {
    if (state.pending.length > 0) commitToBase(state, settled)
  } else {
    restoreBase(queryClient, state)
    replay(queryClient, state.pending)
  }
  keepBaseFor(state)
  releaseIfIdle(queryClient, state)
}

// In-flight reads are cancelled first, so a response that left before the change can't land
// after it and undo it on screen. Its keys are reserved before that, so a read asked for while
// the cancel is under way waits for the change too.
const applyPatches = async (
  queryClient: QueryClient,
  patches: readonly Patch[]
): Promise<Pending> => {
  const state = inFlightOf(queryClient)
  const reservation: Pending = { patches }
  state.reserved.push(reservation)
  const unreserve = () => {
    state.reserved = state.reserved.filter((each) => each !== reservation)
  }
  try {
    await Promise.all(
      patches.map(({ queryKey }) => queryClient.cancelQueries({ queryKey }))
    )
  } catch (error) {
    unreserve()
    void invalidateAll(queryClient, [])
    throw error
  }
  unreserve()
  for (const { queryKey } of patches) {
    for (const [key, data] of queryClient.getQueriesData({ queryKey })) {
      const hash = hashKey(key)
      if (!state.base.has(hash)) state.base.set(hash, [key, data])
    }
  }
  for (const change of patches) change.apply(queryClient)
  state.pending.push(reservation)
  return reservation
}

const rollback = (queryClient: QueryClient, pending: Pending) =>
  settle(queryClient, pending, false)

const keep = (queryClient: QueryClient, pending: Pending) =>
  settle(queryClient, pending, true)

const isHeld = (state: InFlight, queryKey: QueryKey) =>
  [...state.reserved, ...state.pending].some((each) => overlaps(each, queryKey))

// Whether a change still in flight shows, or is about to show, a patch a read under these keys
// would replace.
const hasPendingOverlap = (
  queryClient: QueryClient,
  keys: readonly QueryKey[]
) => {
  const state = inFlight.get(queryClient)
  return state ? keys.some((queryKey) => isHeld(state, queryKey)) : false
}

const invalidateNow = (queryClient: QueryClient, keys: readonly QueryKey[]) =>
  Promise.all(
    keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))
  )

const uniqueKeys = (keys: readonly QueryKey[]) => [
  ...new Map(keys.map((queryKey) => [hashKey(queryKey), queryKey])).values(),
]

// A key some change still in flight shows a patch under waits until the last such change
// settles, which then reads it along with its own. Every read asked for goes through here, so a
// settled change's follow-up work can't refetch over a change still on screen either.
const invalidateAll = (queryClient: QueryClient, keys: readonly QueryKey[]) => {
  const state = inFlight.get(queryClient)
  if (!state) return invalidateNow(queryClient, uniqueKeys(keys))
  const waiting = uniqueKeys([...state.deferredInvalidations, ...keys])
  const isBlocked = (queryKey: QueryKey) => isHeld(state, queryKey)
  state.deferredInvalidations = waiting.filter(isBlocked)
  releaseIfIdle(queryClient, state)
  return invalidateNow(
    queryClient,
    waiting.filter((queryKey) => !isBlocked(queryKey))
  )
}

type OptimisticMutationOptions<TVariables, TData> = {
  mutationFn: (
    variables: TVariables,
    context: { client: QueryClient }
  ) => Promise<TData>
  patches?: (variables: TVariables, queryClient: QueryClient) => Patch[]
  invalidates: (variables: TVariables) => QueryKey[]
  onSuccess?: (
    data: TData,
    variables: TVariables,
    queryClient: QueryClient
  ) => unknown
  // A mutation that shows its own error skips the shared toast.
  onError?: (error: Error, variables: TVariables) => void
  // Runs after the cache is reconciled, so follow-up work reads what the server stored.
  afterSettled?: (queryClient: QueryClient) => Promise<unknown>
}

// The cache shows the change at once, goes back to what it was if the server refuses it, and
// is read again from the server either way.
const optimisticMutationOptions = <TVariables, TData>(
  options: OptimisticMutationOptions<TVariables, TData>
) => ({
  mutationFn: options.mutationFn,
  meta: options.onError ? { suppressErrorToast: true } : undefined,
  onMutate: async (
    variables: TVariables,
    { client }: { client: QueryClient }
  ) => ({
    pending: await applyPatches(
      client,
      options.patches?.(variables, client) ?? []
    ),
  }),
  onError: (
    error: Error,
    variables: TVariables,
    result: { pending: Pending } | undefined,
    { client }: { client: QueryClient }
  ) => {
    if (result) rollback(client, result.pending)
    options.onError?.(error, variables)
  },
  onSuccess: (
    data: TData,
    variables: TVariables,
    result: { pending: Pending },
    { client }: { client: QueryClient }
  ) => {
    keep(client, result.pending)
    return options.onSuccess?.(data, variables, client)
  },
  onSettled: async (
    _data: TData | undefined,
    _error: Error | null,
    variables: TVariables,
    _result: { pending: Pending } | undefined,
    { client }: { client: QueryClient }
  ) => {
    await invalidateAll(client, options.invalidates(variables))
    await options.afterSettled?.(client)
  },
})

const useOptimisticMutation = <TVariables, TData>(
  options: OptimisticMutationOptions<TVariables, TData>
) => useMutation(optimisticMutationOptions(options))

export {
  applyPatches,
  hasPendingOverlap,
  invalidateAll,
  optimisticMutationOptions,
  patch,
  rollback,
  useOptimisticMutation,
}
export type { OptimisticMutationOptions, Patch }

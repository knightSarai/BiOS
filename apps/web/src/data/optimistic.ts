import {
  useMutation,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"

// One change to the cached queries under a prefix; every query under it holds the same shape.
type Patch = {
  queryKey: QueryKey
  apply: (queryClient: QueryClient) => void
}

type Snapshot = (readonly [QueryKey, unknown])[]

const patch = <T>(queryKey: QueryKey, update: (data: T) => T): Patch => ({
  queryKey,
  apply: (queryClient) => {
    queryClient.setQueriesData<T>({ queryKey }, (data) =>
      data === undefined ? data : update(data)
    )
  },
})

// In-flight reads are cancelled first, so a response that left before the change can't land
// after it and undo it on screen.
const applyPatches = async (
  queryClient: QueryClient,
  patches: readonly Patch[]
): Promise<Snapshot> => {
  await Promise.all(
    patches.map(({ queryKey }) => queryClient.cancelQueries({ queryKey }))
  )
  const snapshot = patches.flatMap(({ queryKey }) =>
    queryClient.getQueriesData({ queryKey })
  )
  for (const change of patches) change.apply(queryClient)
  return snapshot
}

const rollback = (queryClient: QueryClient, snapshot: Snapshot) => {
  for (const [queryKey, data] of snapshot) {
    queryClient.setQueryData(queryKey, data)
  }
}

const invalidateAll = (queryClient: QueryClient, keys: readonly QueryKey[]) =>
  Promise.all(
    keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))
  )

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
    snapshot: await applyPatches(
      client,
      options.patches?.(variables, client) ?? []
    ),
  }),
  onError: (
    error: Error,
    variables: TVariables,
    result: { snapshot: Snapshot } | undefined,
    { client }: { client: QueryClient }
  ) => {
    if (result) rollback(client, result.snapshot)
    options.onError?.(error, variables)
  },
  onSuccess: (
    data: TData,
    variables: TVariables,
    _result: { snapshot: Snapshot },
    { client }: { client: QueryClient }
  ) => options.onSuccess?.(data, variables, client),
  onSettled: async (
    _data: TData | undefined,
    _error: Error | null,
    variables: TVariables,
    _result: { snapshot: Snapshot } | undefined,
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
  invalidateAll,
  optimisticMutationOptions,
  patch,
  rollback,
  useOptimisticMutation,
}
export type { OptimisticMutationOptions, Patch, Snapshot }

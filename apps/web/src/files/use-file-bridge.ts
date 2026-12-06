import { useMemo } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useStore } from "jotai"
import { trpcClient } from "@/trpc/client"
import { createFileBridge } from "./create-file-bridge"

type FileBridgeWorkspace = { slug: string; id: string }

const useFileBridge = ({ slug, id }: FileBridgeWorkspace) => {
  const store = useStore()
  const queryClient = useQueryClient()

  // The editor mounts once per bridge, so a new bridge each render would remount it.
  return useMemo(
    () =>
      createFileBridge({
        store,
        queryClient,
        client: trpcClient,
        workspaceSlug: slug,
        workspaceId: id,
      }),
    [store, queryClient, slug, id]
  )
}

export { useFileBridge }

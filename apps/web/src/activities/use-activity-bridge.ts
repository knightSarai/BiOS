import { useMemo } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { dataClient } from "@/trpc/data-client"
import {
  createActivityBridge,
  createDraftActivityBridge,
} from "./create-activity-bridge"

type BridgeWorkspace = {
  name: string
  slug: string
}

type BridgeSource =
  | { kind: "document"; documentId: string }
  | { kind: "activity"; activityId: string }

const useActivityBridge = (
  workspace: BridgeWorkspace,
  source: BridgeSource
) => {
  const queryClient = useQueryClient()
  const router = useRouter()
  const sourceId =
    source.kind === "document" ? source.documentId : source.activityId

  // The editor mounts once per bridge, so a new bridge each render would remount it.
  return useMemo(
    () =>
      createActivityBridge({
        queryClient,
        workspace: workspace.slug,
        origin: (blockId) => {
          if (source.kind === "document") {
            return { kind: "document", documentId: sourceId, blockId }
          }
          return { kind: "activity", activityId: sourceId, blockId }
        },
        parentId: source.kind === "activity" ? sourceId : null,
        areaId: async () => {
          if (source.kind === "activity") {
            const parent = await dataClient.activities.byId.query({
              workspace: workspace.slug,
              id: sourceId,
            })
            if (parent) return parent.areaId
          }
          const area = await dataClient.areas.ensureDefault.mutate({
            workspace: workspace.slug,
            workspaceName: workspace.name,
          })
          return area.id
        },
        open: (activityId) => {
          void router.navigate({
            to: "/$workspace/activities/$activityId",
            params: { workspace: workspace.slug, activityId },
          })
        },
      }),
    [queryClient, router, workspace.name, workspace.slug, source.kind, sourceId]
  )
}

const useDraftActivityBridge = (workspace: { slug: string }) => {
  const queryClient = useQueryClient()
  const router = useRouter()
  const { slug } = workspace

  // The editor mounts once per bridge, so a new bridge each render would remount it.
  return useMemo(
    () =>
      createDraftActivityBridge({
        queryClient,
        workspace: slug,
        open: (activityId) => {
          void router.navigate({
            to: "/$workspace/activities/$activityId",
            params: { workspace: slug, activityId },
          })
        },
      }),
    [queryClient, router, slug]
  )
}

export { useActivityBridge, useDraftActivityBridge }

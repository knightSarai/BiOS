import {
  MutationObserver,
  QueryObserver,
  type QueryClient,
} from "@tanstack/react-query"
import { toast } from "sonner"
import type { ActivityOrigin } from "@knight-os/data/schema"
import type { ActivityBridge, ActivityDraft } from "@/editor/activity-bridge"
import {
  activityKeys,
  toggleActivityDoneOptions,
} from "@/data/activity-mutations"
import { activitySummaryQuery } from "@/data/activity-queries"
import { dataKeys } from "@/data/keys"
import { invalidateAll } from "@/data/optimistic"
import { rearmQuietly } from "@/data/routine-sync"
import { dataClient } from "@/trpc/data-client"

type ActivityBridgeOptions = {
  queryClient: QueryClient
  workspace: string
  origin: (blockId: string | null) => ActivityOrigin | null
  parentId?: string | null
  areaId: () => Promise<string>
  open: (activityId: string) => void
}

const countLabel = (count: number) =>
  count === 1 ? "1 activity" : `${count} activities`

const createActivityBridge = (options: ActivityBridgeOptions) => {
  const { queryClient, workspace } = options
  const pending = new Set<string>()
  const createdHere = new Set<string>()
  const discarded = new Set<string>()
  let queue: Promise<void> = Promise.resolve()

  // Creating, discarding and restoring run one after another, so an undo that
  // lands while its activities are still being created waits for them.
  const enqueue = (task: () => Promise<void>) => {
    queue = queue.then(task).catch(() => {
      toast.error("Something went wrong while updating activities.")
    })
  }

  const invalidate = () => invalidateAll(queryClient, activityKeys(workspace))

  // Any of these can change the running routine's tree or its playing activity.
  const invalidateAndRearm = async () => {
    await invalidate()
    await rearmQuietly(queryClient, workspace)
  }

  const create = (drafts: ActivityDraft[]) => {
    const ids = drafts.map((draft) => draft.activityId)
    for (const id of ids) {
      pending.add(id)
      createdHere.add(id)
    }

    // The server writes each activity's titled body with it.
    enqueue(async () => {
      let created: Awaited<
        ReturnType<typeof dataClient.activities.createMany.mutate>
      >
      try {
        const areaId = await options.areaId()
        created = await dataClient.activities.createMany.mutate({
          workspace,
          activities: drafts.map((draft) => ({
            id: draft.activityId,
            areaId,
            goalId: null,
            parentId: options.parentId ?? null,
            title: draft.title,
            status: draft.status,
            origin: options.origin(draft.blockId),
          })),
        })
      } catch {
        for (const id of ids) pending.delete(id)
        await invalidate()
        toast.error(
          "Couldn't create the activities. Undo to get the text back."
        )
        return
      }

      await invalidateAndRearm()
      for (const id of ids) pending.delete(id)
      const [first] = created
      toast.success(
        created.length === 1 && first
          ? `Created ${first.key}`
          : `Created ${countLabel(created.length)}`
      )
    })
  }

  const discard: ActivityBridge["discard"] = (activityIds) => {
    const ownIds = activityIds.filter((id) => createdHere.has(id))
    if (ownIds.length === 0) return
    enqueue(async () => {
      let removed = 0
      try {
        for (const id of ownIds) {
          const deleted = await dataClient.activities.delete.mutate({
            workspace,
            id,
          })
          if (deleted) {
            discarded.add(id)
            queryClient.removeQueries({
              queryKey: dataKeys.activityDetail(workspace, id),
            })
            removed += 1
          }
        }
      } catch {
        toast.error("Undo couldn't remove the activities it created.")
      }
      await invalidateAndRearm()
      if (removed > 0) toast(`Undo removed ${countLabel(removed)}`)
    })
  }

  const restore: ActivityBridge["restore"] = (activityIds) => {
    if (!activityIds.some((id) => createdHere.has(id))) return
    enqueue(async () => {
      let restored = 0
      try {
        for (const id of activityIds) {
          if (!discarded.has(id)) continue
          const wasRestored = await dataClient.activities.restore.mutate({
            workspace,
            id,
          })
          discarded.delete(id)
          if (wasRestored) restored += 1
        }
      } catch {
        toast.error("Redo couldn't bring the activities back.")
      }
      await invalidateAndRearm()
      if (restored > 0) toast(`Redo brought back ${countLabel(restored)}`)
    })
  }

  return {
    ...createActivityChipBridge(options, pending),
    create,
    discard,
    restore,
  } satisfies ActivityBridge
}

type ActivityChipBridgeOptions = Pick<
  ActivityBridgeOptions,
  "queryClient" | "workspace" | "open"
>

// Showing, opening and checking off activity chips, without creating any.
const createActivityChipBridge = (
  { queryClient, workspace, open }: ActivityChipBridgeOptions,
  pending: ReadonlySet<string> = new Set()
) => {
  const toggleDone = new MutationObserver(
    queryClient,
    toggleActivityDoneOptions(workspace, () =>
      toast.error("Couldn't update that activity.")
    )
  )

  return {
    observe: (activityId, onChange) => {
      const observer = new QueryObserver(
        queryClient,
        activitySummaryQuery(workspace, activityId)
      )
      const emit = (
        summary: ReturnType<typeof observer.getCurrentResult>["data"]
      ) =>
        onChange(
          summary === null && pending.has(activityId) ? undefined : summary
        )
      emit(observer.getCurrentResult().data)
      return observer.subscribe((result) => emit(result.data))
    },
    toggleDone: (activityId) => {
      toggleDone.mutate(activityId).catch(() => undefined)
    },
    open,
  } satisfies Pick<ActivityBridge, "observe" | "toggleDone" | "open">
}

// A body drafted before its activity exists has nowhere to put new activities yet; chips
// pasted from elsewhere still show, open and check off.
const createDraftActivityBridge = (
  options: ActivityChipBridgeOptions
): ActivityBridge => ({
  ...createActivityChipBridge(options),
  create: null,
  discard: () => undefined,
  restore: () => undefined,
})

export { createActivityBridge, createDraftActivityBridge }
export type { ActivityBridgeOptions }

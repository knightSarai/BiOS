import { useMutation, type QueryClient } from "@tanstack/react-query"
import { now, parseUtc } from "@knight-os/core/datetime"
import {
  isDefaultArea,
  uuidV7,
  type ActivityStatus,
  type AreaColor,
  type FieldValue,
  type TimerConfig,
  type TimerSound,
} from "@knight-os/data/domain"
import { pullActiveContent } from "@/editor/active-providers"
import { dataClient } from "@/trpc/data-client"
import {
  activityRowPatches,
  areaCountPatch,
  moveToAreaPatches,
  removalPatches,
  renamePatches,
  statusPatches,
  toggleDonePatches,
  type AreaWithCount,
} from "./activity-cache"
import { dataKeys } from "./keys"
import {
  optimisticMutationOptions,
  patch,
  useOptimisticMutation,
} from "./optimistic"
import {
  applyRoutine,
  rearmQuietly,
  routineActionPatches,
  routineAffectedKeys,
  type RoutineRequest,
} from "./routine-sync"
import type {
  ActivitySummary,
  LoggedSession,
  LoggedSpan,
  NewActivity,
  SeriesHolder,
} from "./types"

// An activity shows on lists, its area's count, the notebook's owners and any routine it's in.
const activityKeys = (workspace: string) => [
  dataKeys.activities(workspace),
  dataKeys.routines(workspace),
  dataKeys.areas(workspace),
  dataKeys.notebook(workspace),
]

const rearm = (workspace: string) => (queryClient: QueryClient) =>
  rearmQuietly(queryClient, workspace)

const withIds = (activities: NewActivity[]) =>
  activities.map((activity) => ({ ...activity, id: activity.id ?? uuidV7() }))

// An activity running when it gains sub-activities stops, so the routine is re-armed.
const useCreateActivities = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({
      activities,
      logged = [],
    }: {
      activities: NewActivity[]
      logged?: LoggedSession[]
    }) =>
      dataClient.activities.createMany.mutate({
        workspace,
        activities: withIds(activities),
        logged: logged.length > 0 ? logged : undefined,
      }),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    // The new-activity form shows the error itself.
    onError: () => undefined,
  })

const useAddSeries = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({
      parentId,
      holder,
      repeats,
      logged = [],
    }: {
      parentId: string
      holder: SeriesHolder
      repeats: NewActivity[]
      logged?: LoggedSpan[]
    }) =>
      dataClient.activities.addSeries.mutate({
        workspace,
        parentId,
        holder: { ...holder, id: holder.id ?? uuidV7() },
        repeats: withIds(repeats),
        logged: logged.length > 0 ? logged : undefined,
      }),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    // The new-activity form shows the error itself.
    onError: () => undefined,
  })

// Done on the activity the timer is playing hands over, so the routine is re-armed.
const useSetActivityStatus = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({
      id,
      status,
      recordTime,
    }: {
      id: string
      status: ActivityStatus
      recordTime?: boolean
    }) =>
      dataClient.activities.setStatus.mutate({
        workspace,
        id,
        status,
        recordTime,
      }),
    patches: ({ id, status }, queryClient) =>
      statusPatches(queryClient, workspace, id, status),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

const toggleActivityDoneOptions = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  optimisticMutationOptions({
    mutationFn: (id: string) =>
      dataClient.activities.toggleDone.mutate({ workspace, id }),
    patches: (id, queryClient) => toggleDonePatches(queryClient, workspace, id),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

const useToggleActivityDone = (workspace: string) =>
  useMutation(toggleActivityDoneOptions(workspace))

const useMoveActivityToArea = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, areaId }: { id: string; areaId: string }) =>
      dataClient.activities.moveToArea.mutate({ workspace, id, areaId }),
    patches: ({ id, areaId }, queryClient) =>
      moveToAreaPatches(queryClient, workspace, id, areaId),
    invalidates: () => activityKeys(workspace),
  })

const useRenameActivity = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      dataClient.activities.rename.mutate({ workspace, id, title }),
    patches: ({ id, title }) => renamePatches(workspace, id, title),
    onSuccess: (_, { id }) => pullActiveContent({ kind: "activity", id }),
    invalidates: () => activityKeys(workspace),
  })

type NewArea = { name: string; key: string; color: AreaColor }

const useCreateArea = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (area: NewArea & { id: string }) =>
      dataClient.areas.create.mutate({ workspace, ...area }),
    patches: (area) => [
      patch<AreaWithCount[]>(dataKeys.areas(workspace), (areas) => [
        ...areas,
        {
          id: area.id,
          workspaceId: "",
          key: area.key,
          name: area.name,
          color: area.color,
          createdAt: parseUtc(now()),
          openCount: 0,
        },
      ]),
    ],
    invalidates: () => [
      dataKeys.areas(workspace),
      dataKeys.notebook(workspace),
    ],
    onError: () => undefined,
  })

const useUpdateArea = (workspace: string, onError?: (error: Error) => void) =>
  useOptimisticMutation({
    mutationFn: ({
      id,
      changes,
    }: {
      id: string
      changes: { name?: string; color?: AreaColor }
    }) => dataClient.areas.update.mutate({ workspace, id, ...changes }),
    patches: ({ id, changes }) => [
      patch<AreaWithCount[]>(dataKeys.areas(workspace), (areas) =>
        areas.map((area) =>
          area.id === id
            ? {
                ...area,
                name: changes.name?.trim() || area.name,
                color: changes.color ?? area.color,
              }
            : area
        )
      ),
    ],
    invalidates: () => activityKeys(workspace),
    onError,
  })

const useDeleteArea = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, intoAreaId }: { id: string; intoAreaId: string }) =>
      dataClient.areas.delete.mutate({ workspace, id, intoAreaId }),
    patches: ({ id, intoAreaId }, queryClient) => {
      const moved =
        queryClient
          .getQueryData<AreaWithCount[]>(dataKeys.areas(workspace))
          ?.find((area) => area.id === id)?.openCount ?? 0
      return [
        areaCountPatch(workspace, { [intoAreaId]: moved }),
        patch<AreaWithCount[]>(dataKeys.areas(workspace), (areas) =>
          isDefaultArea(id) ? areas : areas.filter((area) => area.id !== id)
        ),
      ]
    },
    invalidates: () => [
      ...activityKeys(workspace),
      dataKeys.goals(workspace),
      dataKeys.documents(workspace),
    ],
    onError: () => undefined,
  })

const useSetActivityGoal = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, goalId }: { id: string; goalId: string | null }) =>
      dataClient.activities.setGoal.mutate({ workspace, id, goalId }),
    patches: ({ id, goalId }) =>
      activityRowPatches(workspace, id, (row) => ({ ...row, goalId })),
    invalidates: () => [...activityKeys(workspace), dataKeys.goals(workspace)],
  })

const useSetActivityDueDate = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, dueDate }: { id: string; dueDate: string | null }) =>
      dataClient.activities.setDueDate.mutate({ workspace, id, dueDate }),
    patches: ({ id, dueDate }) =>
      activityRowPatches(workspace, id, (row) => ({ ...row, dueDate })),
    invalidates: () => activityKeys(workspace),
  })

const withFieldValue = (
  fields: Record<string, FieldValue>,
  fieldId: string,
  value: FieldValue | null
) => {
  const rest = Object.fromEntries(
    Object.entries(fields).filter(([id]) => id !== fieldId)
  )
  return value === null ? rest : { ...rest, [fieldId]: value }
}

const useSetActivityField = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({
      id,
      fieldId,
      value,
    }: {
      id: string
      fieldId: string
      value: FieldValue | null
    }) =>
      dataClient.activities.setFieldValue.mutate({
        workspace,
        id,
        fieldId,
        value,
      }),
    patches: ({ id, fieldId, value }) =>
      activityRowPatches(workspace, id, (row) => ({
        ...row,
        fields: withFieldValue(row.fields, fieldId, value),
      })),
    invalidates: () => activityKeys(workspace),
    onError,
  })

// A type can carry the timer an activity plays.
const useChangeActivityType = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({ id, typeId }: { id: string; typeId: string | null }) =>
      dataClient.activities.changeType.mutate({ workspace, id, typeId }),
    patches: ({ id, typeId }) =>
      activityRowPatches(workspace, id, (row) => ({ ...row, typeId })),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

// A running routine's hand-overs move with its timers, so they're re-armed from the new ones.
const useSetActivityTimer = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({ id, timer }: { id: string; timer: TimerConfig | null }) =>
      dataClient.activities.setTimer.mutate({ workspace, id, timer }),
    patches: ({ id, timer }) =>
      activityRowPatches(workspace, id, (row) => ({ ...row, timer })),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

const useSetActivitySound = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({ id, sound }: { id: string; sound: TimerSound }) =>
      dataClient.activities.setSound.mutate({ workspace, id, sound }),
    patches: ({ id, sound }) =>
      activityRowPatches(workspace, id, (row) => ({
        ...row,
        timer: row.timer ? { ...row.timer, sound } : row.timer,
      })),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

const useSetActivityParent = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({ id, parentId }: { id: string; parentId: string | null }) =>
      dataClient.routines.move.mutate({ workspace, id, parentId }),
    patches: ({ id, parentId }) => [
      ...activityRowPatches(workspace, id, (row) => ({ ...row, parentId })),
      patch<ActivitySummary | null>(
        dataKeys.activitySummary(workspace, id),
        (summary) => (summary ? { ...summary, parentId } : summary)
      ),
    ],
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

// Ids are chosen here for the copy and every sub-activity this device already knows of.
const copyIdsFor = (
  queryClient: QueryClient,
  workspace: string,
  id: string
) => {
  const descendants =
    queryClient.getQueryData<ActivitySummary[]>(
      dataKeys.subActivities(workspace, id)
    ) ?? []
  return Object.fromEntries(
    [id, ...descendants.map((row) => row.id)].map((sourceId) => [
      sourceId,
      uuidV7(),
    ])
  )
}

// A copy that lands in a running routine changes what comes next, so the routine is re-armed.
const useDuplicateActivity = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({
      id,
      copyIds,
    }: {
      id: string
      copyIds: Record<string, string>
    }) => dataClient.activities.duplicate.mutate({ workspace, id, copyIds }),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError,
  })

// Every routine action can tick activities, add laps and move time, so it refreshes them all.
// The tap shows at once from the shared engine; the server's session then replaces it.
const useRoutineAction = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (request: RoutineRequest, { client }) =>
      applyRoutine(client, workspace, request),
    patches: (request, queryClient) =>
      routineActionPatches(queryClient, workspace, request),
    invalidates: () => routineAffectedKeys(workspace),
    onError: () => undefined,
  })

const useLogTime = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ sessions }: { sessions: LoggedSession[] }) =>
      dataClient.activities.logTime.mutate({ workspace, sessions }),
    invalidates: () => activityKeys(workspace),
    afterSettled: rearm(workspace),
    onError: () => undefined,
  })

// Re-armed from what's left, so deleting a step that isn't playing keeps the routine's sounds.
const useDeleteActivity = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: () => dataClient.activities.delete.mutate({ workspace, id }),
    patches: (_, queryClient) => removalPatches(queryClient, workspace, id),
    onSuccess: (_, __, queryClient) =>
      queryClient.removeQueries({
        queryKey: dataKeys.activityDetail(workspace, id),
      }),
    invalidates: () => [...activityKeys(workspace), dataKeys.goals(workspace)],
    afterSettled: rearm(workspace),
  })

const useRestoreActivity = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (id: string) =>
      dataClient.activities.restore.mutate({ workspace, id }),
    invalidates: () => [...activityKeys(workspace), dataKeys.goals(workspace)],
    afterSettled: rearm(workspace),
  })

export {
  activityKeys,
  copyIdsFor,
  toggleActivityDoneOptions,
  useAddSeries,
  useChangeActivityType,
  useCreateActivities,
  useCreateArea,
  useDeleteActivity,
  useDeleteArea,
  useDuplicateActivity,
  useLogTime,
  useMoveActivityToArea,
  useRenameActivity,
  useRestoreActivity,
  useRoutineAction,
  useSetActivityDueDate,
  useSetActivityField,
  useSetActivityGoal,
  useSetActivityParent,
  useSetActivitySound,
  useSetActivityStatus,
  useSetActivityTimer,
  useToggleActivityDone,
  useUpdateArea,
}
export type { NewArea }

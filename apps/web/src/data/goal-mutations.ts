import { now, parseUtc } from "@knight-os/core/datetime"
import type { GoalStatus } from "@knight-os/data/domain"
import type { GoalRow } from "@knight-os/data/schema"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"
import { patch, useOptimisticMutation, type Patch } from "./optimistic"

// A goal names its notebook folder and shows on its activities' pages.
const goalKeys = (workspace: string) => [
  dataKeys.goals(workspace),
  dataKeys.notebook(workspace),
  dataKeys.activities(workspace),
]

const goalPatches = (
  workspace: string,
  id: string,
  change: (goal: GoalRow) => GoalRow
): Patch[] => [
  patch<GoalRow[]>(dataKeys.goalList(workspace), (goals) =>
    goals.map((goal) => (goal.id === id ? change(goal) : goal))
  ),
  patch<GoalRow | null>(dataKeys.goalDetail(workspace, id), (goal) =>
    goal ? change(goal) : goal
  ),
]

const useCreateGoal = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      dataClient.goals.create.mutate({ workspace, id, title }),
    patches: ({ id, title }) => [
      patch<GoalRow[]>(dataKeys.goalList(workspace), (goals) => {
        const timestamp = parseUtc(now())
        return [
          ...goals,
          {
            id,
            workspaceId: "",
            title: title.trim(),
            status: "active",
            targetMonth: null,
            icon: null,
            description: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ]
      }),
    ],
    invalidates: () => goalKeys(workspace),
  })

const useSaveGoalTitle = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: (title: string) =>
      dataClient.goals.saveTitle.mutate({ workspace, id, title }),
    patches: (title) =>
      goalPatches(workspace, id, (goal) => ({ ...goal, title: title.trim() })),
    invalidates: () => goalKeys(workspace),
  })

const useSetGoalDescription = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: (description: string | null) =>
      dataClient.goals.setDescription.mutate({ workspace, id, description }),
    patches: (description) =>
      goalPatches(workspace, id, (goal) => ({ ...goal, description })),
    invalidates: () => goalKeys(workspace),
  })

const useSetGoalStatus = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: (status: GoalStatus) =>
      dataClient.goals.setStatus.mutate({ workspace, id, status }),
    patches: (status) =>
      goalPatches(workspace, id, (goal) => ({ ...goal, status })),
    invalidates: () => goalKeys(workspace),
  })

const useSetGoalTargetMonth = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: (targetMonth: string | null) =>
      dataClient.goals.setTargetMonth.mutate({ workspace, id, targetMonth }),
    patches: (targetMonth) =>
      goalPatches(workspace, id, (goal) => ({ ...goal, targetMonth })),
    invalidates: () => goalKeys(workspace),
  })

const useSetGoalIcon = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ goalId, icon }: { goalId: string; icon: string | null }) =>
      dataClient.goals.setIcon.mutate({ workspace, id: goalId, icon }),
    patches: ({ goalId, icon }) =>
      goalPatches(workspace, goalId, (goal) => ({ ...goal, icon })),
    invalidates: () => goalKeys(workspace),
  })

const useDeleteGoal = (workspace: string, id: string) =>
  useOptimisticMutation({
    mutationFn: () => dataClient.goals.delete.mutate({ workspace, id }),
    patches: () => [
      patch<GoalRow[]>(dataKeys.goalList(workspace), (goals) =>
        goals.filter((goal) => goal.id !== id)
      ),
    ],
    onSuccess: (_, __, queryClient) =>
      queryClient.removeQueries({
        queryKey: dataKeys.goalDetail(workspace, id),
      }),
    invalidates: () => [...goalKeys(workspace), dataKeys.documents(workspace)],
  })

const useRestoreGoal = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (id: string) =>
      dataClient.goals.restore.mutate({ workspace, id }),
    invalidates: () => [...goalKeys(workspace), dataKeys.documents(workspace)],
  })

export {
  useCreateGoal,
  useDeleteGoal,
  useRestoreGoal,
  useSaveGoalTitle,
  useSetGoalDescription,
  useSetGoalIcon,
  useSetGoalStatus,
  useSetGoalTargetMonth,
}

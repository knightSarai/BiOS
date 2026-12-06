import { useSuspenseQuery } from "@tanstack/react-query"
import { createFileRoute, Link } from "@tanstack/react-router"
import { useAtom, useSetAtom } from "jotai"
import { ChevronRight, Plus, Target } from "lucide-react"
import { uuidV7 } from "@knight-os/data/domain"
import { ColorDot } from "@/activities/components/ColorDot"
import { EmptyState } from "@/components/common/EmptyState"
import { Button } from "@/components/ui/button"
import { GoalIcon } from "@/goals/components/GoalIcon"
import { collapsedGoalGroupsAtom, newGoalAtom } from "@/goals/ui-state"
import { goalGroups } from "@/goals/order"
import { EMPTY_PROGRESS, progressByGoal } from "@/goals/progress"
import { goalStatusLabels } from "@/goals/status"
import { formatTargetMonth } from "@/goals/target-month"
import { activityListQuery, areasQuery } from "@/data/activity-queries"
import { useCreateGoal } from "@/data/goal-mutations"
import { goalListQuery } from "@/data/goal-queries"
import { cn } from "@/lib/utils"
import { Page } from "@layout/content/Page"
import { OFFLINE_ACTION_MESSAGE, useIsOffline } from "@/data/connection"

export const Route = createFileRoute("/_authenticated/$workspace/_app/goals/")({
  ssr: false,
  staticData: { crumb: { label: "Goals", icon: Target } },
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.ensureQueryData(
        goalListQuery(context.workspace.slug)
      ),
      context.queryClient.ensureQueryData(areasQuery(context.workspace)),
      context.queryClient.ensureQueryData(
        activityListQuery(context.workspace.slug)
      ),
    ]),
  component: GoalsPage,
})

// Past two areas the names crowd the title out, so only the dots show.
const NAMED_AREAS = 2

function GoalsPage() {
  const { workspace } = Route.useRouteContext()
  const navigate = Route.useNavigate()
  const { data: goals } = useSuspenseQuery(goalListQuery(workspace.slug))
  const { data: areas } = useSuspenseQuery(areasQuery(workspace))
  const { data: activities } = useSuspenseQuery(
    activityListQuery(workspace.slug)
  )
  const [collapsed, setCollapsed] = useAtom(collapsedGoalGroupsAtom)
  const createGoal = useCreateGoal(workspace.slug)
  const offline = useIsOffline()
  const setNewGoal = useSetAtom(newGoalAtom)
  const progress = progressByGoal(activities)

  const create = async () => {
    const goalId = uuidV7()
    await createGoal.mutateAsync({ id: goalId, title: "" })
    setNewGoal(goalId)
    await navigate({
      to: "/$workspace/goals/$goalId",
      params: { workspace: workspace.slug, goalId },
    })
  }

  return (
    <Page.Layout>
      <Page.Header>
        <Page.HeaderContent>
          <Page.Title>Goals</Page.Title>
        </Page.HeaderContent>
        <Page.HeaderActions>
          <Button
            onClick={() => void create()}
            disabled={createGoal.isPending || offline}
            title={offline ? OFFLINE_ACTION_MESSAGE : undefined}
          >
            <Plus data-icon="inline-start" />
            New goal
          </Button>
        </Page.HeaderActions>
      </Page.Header>
      <Page.Body>
        <Page.ScrollArea>
          <Page.Content>
            {goals.length === 0 ? (
              <EmptyState.Root>
                <EmptyState.Icon icon={Target} />
                <EmptyState.Text>
                  <EmptyState.Title>No goals yet</EmptyState.Title>
                </EmptyState.Text>
              </EmptyState.Root>
            ) : (
              <div className="flex flex-col gap-1 text-sm">
                {goalGroups(goals).map((group) => {
                  const open = !collapsed.includes(group.status)
                  const label = goalStatusLabels[group.status]
                  return (
                    <section key={group.status} aria-label={label}>
                      <h2>
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() =>
                            setCollapsed(
                              open
                                ? [...collapsed, group.status]
                                : collapsed.filter(
                                    (status) => status !== group.status
                                  )
                            )
                          }
                          className="flex min-h-9 w-full items-center gap-2 rounded-md bg-muted/60 px-3 text-left text-sm font-medium hover:bg-muted max-md:min-h-11"
                        >
                          <ChevronRight
                            aria-hidden
                            className={cn(
                              "size-3.5 text-muted-foreground transition-transform",
                              open && "rotate-90"
                            )}
                          />
                          {label}
                          <span className="font-normal text-muted-foreground">
                            {group.goals.length}
                          </span>
                        </button>
                      </h2>
                      {open ? (
                        <ul className="flex flex-col py-1">
                          {group.goals.map((goal) => {
                            const counts =
                              progress.get(goal.id) ?? EMPTY_PROGRESS
                            const goalAreas = areas.filter((area) =>
                              counts.areaIds.has(area.id)
                            )
                            const named = goalAreas.length <= NAMED_AREAS
                            return (
                              <li key={goal.id}>
                                <Link
                                  to="/$workspace/goals/$goalId"
                                  params={{
                                    workspace: workspace.slug,
                                    goalId: goal.id,
                                  }}
                                  className="flex items-start gap-3 rounded-md px-3 py-2.5 transition-colors hover:bg-accent/50 md:min-h-10 md:items-center md:py-1.5"
                                >
                                  <GoalIcon
                                    icon={goal.icon}
                                    className="max-md:mt-0.5"
                                  />
                                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 md:flex-row md:items-center md:gap-4">
                                    <span
                                      dir="auto"
                                      className={cn(
                                        "min-w-0 md:flex-1 md:truncate",
                                        !goal.title && "text-muted-foreground",
                                        goal.status === "dropped" &&
                                          "line-through"
                                      )}
                                    >
                                      {goal.title || "Untitled goal"}
                                    </span>
                                    <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground empty:hidden md:shrink-0 md:flex-nowrap">
                                      {goalAreas.map((area) => (
                                        <span
                                          key={area.id}
                                          title={area.name}
                                          className="inline-flex items-center gap-1.5"
                                        >
                                          <ColorDot
                                            color={area.color}
                                            className="size-2 shrink-0"
                                          />
                                          {named ? area.name : null}
                                        </span>
                                      ))}
                                      <span className="tabular-nums empty:hidden md:w-14 md:text-right md:empty:block">
                                        {counts.total > 0 ? (
                                          <>
                                            <span className="text-foreground">
                                              {counts.done}
                                            </span>{" "}
                                            of {counts.total}
                                          </>
                                        ) : null}
                                      </span>
                                      <span className="empty:hidden md:w-16 md:text-right md:empty:block">
                                        {goal.targetMonth
                                          ? formatTargetMonth(goal.targetMonth)
                                          : null}
                                      </span>
                                    </span>
                                  </span>
                                </Link>
                              </li>
                            )
                          })}
                        </ul>
                      ) : null}
                    </section>
                  )
                })}
              </div>
            )}
          </Page.Content>
        </Page.ScrollArea>
      </Page.Body>
    </Page.Layout>
  )
}

import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { createFileRoute, notFound } from "@tanstack/react-router"
import { useSetAtom } from "jotai"
import { CircleDashed, Plus } from "lucide-react"
import { openNewActivityAtom } from "@/activities/new-activity"
import { EmptyState } from "@/components/common/EmptyState"
import { NotFound } from "@/components/common/NotFound"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { goalProgress } from "@/goals/progress"
import { activityListQuery, areasQuery } from "@/local-db/activity-queries"
import { goalQuery } from "@/local-db/goal-queries"
import { entityDocumentsQuery } from "@/local-db/notebook-queries"
import { OwnerDocuments } from "@/notebook/components/OwnerDocuments"
import type { Owner } from "@/notebook/owners"
import { Page } from "@layout/content/Page"
import {
  ActivityList,
  ActivityListControls,
} from "../activities/-components/ActivityList"
import { PropertiesAside } from "../activities/-components/PropertiesAside"
import { GoalCrumb } from "./-components/GoalCrumb"
import { GoalHeading } from "./-components/GoalHeading"
import { GoalProperties } from "./-components/GoalProperties"

type GoalSearch = { tab?: "documents" }

export const Route = createFileRoute(
  "/_authenticated/$workspace/_app/goals/$goalId"
)({
  ssr: false,
  staticData: { crumb: { label: "Goal", Title: GoalCrumb } },
  validateSearch: (search: Record<string, unknown>): GoalSearch =>
    search.tab === "documents" ? { tab: "documents" } : {},
  loader: async ({ context, params }) => {
    const query = goalQuery(context.workspace.id, params.goalId)
    const [goal] = await Promise.all([
      context.queryClient.ensureQueryData(query),
      context.queryClient.ensureQueryData(areasQuery(context.workspace)),
      context.queryClient.ensureQueryData(
        activityListQuery(context.workspace.id)
      ),
    ])
    if (!goal) {
      context.queryClient.removeQueries({ queryKey: query.queryKey })
      throw notFound()
    }
  },
  component: GoalPage,
  notFoundComponent: GoalNotFound,
})

const tabTriggerClassName =
  "flex-none gap-1.5 px-0 text-sm max-md:h-11 [&>span]:font-normal [&>span]:text-muted-foreground [&>span]:tabular-nums"

function GoalPage() {
  const { workspace } = Route.useRouteContext()
  const { goalId } = Route.useParams()
  const { tab = "activities" } = Route.useSearch()
  const navigate = Route.useNavigate()
  const owner: Owner = { kind: "goal", id: goalId }
  const { data: goal } = useSuspenseQuery(goalQuery(workspace.id, goalId))
  const { data: areas } = useSuspenseQuery(areasQuery(workspace))
  // The whole workspace, so a sub-activity's parent outside the goal still shows.
  const { data: activities } = useSuspenseQuery(activityListQuery(workspace.id))
  const { data: documents } = useQuery(
    entityDocumentsQuery(workspace.id, owner)
  )
  const openNewActivity = useSetAtom(openNewActivityAtom)
  if (!goal) return <GoalNotFound />
  const timezone = workspace.settings.timezone
  const progress = goalProgress(
    activities.filter((activity) => activity.goalId === goalId)
  )
  const goalAreas = areas.filter((area) => progress.areaIds.has(area.id))
  const hasActivities = activities.some(
    (activity) => activity.goalId === goalId && activity.generated === null
  )
  const documentCount =
    (documents?.inFolder.length ?? 0) + (documents?.attached.length ?? 0)
  const newActivity = () =>
    openNewActivity({ areaId: null, goalId, typeId: null, parent: null })
  const properties = {
    goal,
    progress,
    areas: goalAreas,
    workspaceId: workspace.id,
    timezone,
  }

  return (
    <Page.Layout>
      <Page.ScrollArea>
        <div className="mx-auto flex w-full max-w-5xl gap-10 px-4 pt-6 md:px-8 md:pt-10">
          <div className="flex min-w-0 flex-1 flex-col gap-6 pb-16">
            <GoalHeading goal={goal} workspaceId={workspace.id} />
            <div className="lg:hidden">
              <GoalProperties {...properties} layout="rows" />
            </div>
            <Tabs
              value={tab}
              onValueChange={(next) =>
                void navigate({
                  search: next === "documents" ? { tab: "documents" } : {},
                  replace: true,
                })
              }
            >
              <div className="flex items-center gap-3 border-b">
                <TabsList
                  variant="line"
                  className="flex-1 justify-start gap-5 p-0"
                >
                  <TabsTrigger
                    value="activities"
                    className={tabTriggerClassName}
                  >
                    Activities <span>{progress.open}</span>
                  </TabsTrigger>
                  <TabsTrigger
                    value="documents"
                    className={tabTriggerClassName}
                  >
                    Documents <span>{documents ? documentCount : ""}</span>
                  </TabsTrigger>
                </TabsList>
                <Button onClick={newActivity} className="mb-1.5 max-md:hidden">
                  <Plus data-icon="inline-start" />
                  New activity
                </Button>
              </div>
              <TabsContent value="activities" className="pt-3 text-sm">
                {hasActivities ? (
                  <div className="flex flex-col gap-3">
                    <ActivityListControls />
                    <ActivityList
                      activities={activities}
                      scope={{ kind: "goal", goalId }}
                      showGenerated={false}
                      areas={areas}
                      workspaceId={workspace.id}
                      workspaceSlug={workspace.slug}
                      timezone={timezone}
                    />
                  </div>
                ) : (
                  <EmptyState.Root>
                    <EmptyState.Icon icon={CircleDashed} />
                    <EmptyState.Text>
                      <EmptyState.Title>No activities yet</EmptyState.Title>
                    </EmptyState.Text>
                  </EmptyState.Root>
                )}
              </TabsContent>
              <TabsContent value="documents" className="pt-3 text-sm">
                <OwnerDocuments
                  owner={owner}
                  activities={activities}
                  workspace={{
                    id: workspace.id,
                    slug: workspace.slug,
                    timezone,
                  }}
                />
              </TabsContent>
            </Tabs>
          </div>
          <PropertiesAside label="Goal properties">
            <GoalProperties {...properties} layout="aside" />
          </PropertiesAside>
        </div>
      </Page.ScrollArea>
      <div className="order-last flex shrink-0 border-t px-4 py-2 md:hidden">
        <Button onClick={newActivity} className="h-11 flex-1">
          <Plus data-icon="inline-start" />
          New activity
        </Button>
      </div>
    </Page.Layout>
  )
}

function GoalNotFound() {
  return (
    <NotFound className="flex-1 py-20">
      <NotFound.Title>Goal not found</NotFound.Title>
      <NotFound.Description>
        It may have been deleted, or it lives on another device.
      </NotFound.Description>
    </NotFound>
  )
}

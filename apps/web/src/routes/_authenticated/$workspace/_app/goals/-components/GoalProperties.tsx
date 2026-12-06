import { ChevronDown } from "lucide-react"
import { ColorDot } from "@/activities/components/ColorDot"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { GoalProgress } from "@/goals/progress"
import {
  GOAL_STATUSES,
  goalStatusLabels,
  type GoalStatus,
} from "@/goals/status"
import { useSetGoalStatus, useSetGoalTargetMonth } from "@/data/goal-mutations"
import type { AreaRow, GoalRow } from "@knight-os/data/schema"
import { cn } from "@/lib/utils"
import { TargetMonthPicker } from "./TargetMonthPicker"
import { useIsOffline } from "@/data/connection"

type GoalPropertiesProps = {
  goal: GoalRow
  progress: GoalProgress
  areas: AreaRow[]
  workspaceSlug: string
  timezone: string
  // The aside on wide screens; full-height touch rows under the title below lg.
  layout: "aside" | "rows"
}

const buttonClassName = {
  aside:
    "flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-accent aria-expanded:bg-accent",
  rows: "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-accent aria-expanded:bg-accent",
}

const valueClassName = {
  aside: "flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 px-2",
  rows: "flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-2",
}

function Property({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  const offline = useIsOffline()
  // A disabled fieldset turns off every control inside it at once; links keep working.
  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)] items-center gap-2">
      <dt className="px-2 text-xs text-muted-foreground">{label}</dt>
      <dd>
        <fieldset
          disabled={offline}
          className="contents [&_button:disabled]:opacity-60"
        >
          {children}
        </fieldset>
      </dd>
    </div>
  )
}

function GoalProperties({
  goal,
  progress,
  areas,
  workspaceSlug,
  timezone,
  layout,
}: GoalPropertiesProps) {
  const setStatus = useSetGoalStatus(workspaceSlug, goal.id)
  const setTarget = useSetGoalTargetMonth(workspaceSlug, goal.id)

  return (
    <dl
      className={cn(
        "flex flex-col text-sm",
        layout === "aside" ? "gap-1" : "-mx-2"
      )}
    >
      <Property label="Status">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label={`Status: ${goalStatusLabels[goal.status]}`}
                className={buttonClassName[layout]}
              />
            }
          >
            <span
              className={cn(
                "flex-1 truncate",
                goal.status === "dropped" && "line-through"
              )}
            >
              {goalStatusLabels[goal.status]}
            </span>
            <ChevronDown className="size-3.5 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-40">
            <DropdownMenuRadioGroup
              value={goal.status}
              onValueChange={(value) => setStatus.mutate(value as GoalStatus)}
            >
              {GOAL_STATUSES.map((status) => (
                <DropdownMenuRadioItem
                  key={status}
                  value={status}
                  className="min-h-8 max-md:min-h-11"
                >
                  {goalStatusLabels[status]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </Property>
      <Property label="Target">
        <TargetMonthPicker
          value={goal.targetMonth}
          timezone={timezone}
          onChange={setTarget.mutate}
          className={buttonClassName[layout]}
        />
      </Property>
      {progress.total > 0 ? (
        <>
          <Property label="Areas">
            <div className={valueClassName[layout]}>
              {areas.map((area) => (
                <span
                  key={area.id}
                  className="inline-flex items-center gap-1.5"
                >
                  <ColorDot color={area.color} className="size-2 shrink-0" />
                  {area.name}
                </span>
              ))}
            </div>
          </Property>
          <Property label="Progress">
            <div className={cn(valueClassName[layout], "tabular-nums")}>
              <span>
                {progress.done}{" "}
                <span className="text-muted-foreground">
                  of {progress.total} done
                </span>
              </span>
            </div>
          </Property>
        </>
      ) : null}
    </dl>
  )
}

export { GoalProperties }

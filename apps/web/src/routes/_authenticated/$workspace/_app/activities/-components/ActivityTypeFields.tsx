import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import { FieldInput } from "@/activities/components/FieldInput"
import { TypeIcon } from "@/activities/components/TypeIcon"
import { TypeMenu } from "@/activities/components/TypeMenu"
import {
  useChangeActivityType,
  useSetActivityField,
} from "@/data/activity-mutations"
import {
  activityFieldLibraryQuery,
  activityTypesQuery,
} from "@/data/activity-queries"
import type { ActivityFieldRow, ActivityRow } from "@knight-os/data/schema"
import { getUserFacingErrorMessage } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { useIsOffline } from "@/data/connection"

type Workspace = { slug: string; timezone: string }

const useActivityType = (activity: ActivityRow, workspaceSlug: string) => {
  const { data: types } = useQuery(activityTypesQuery(workspaceSlug))
  return {
    types: types ?? [],
    type: types?.find((candidate) => candidate.id === activity.typeId) ?? null,
  }
}

// Values stay with the activity, so changing type needs no warning.
function TypeControl({
  activity,
  workspace,
  className,
}: {
  activity: ActivityRow
  workspace: Workspace
  className: string
}) {
  const { types, type } = useActivityType(activity, workspace.slug)
  const changeType = useChangeActivityType(workspace.slug, () =>
    toast.error("Couldn't change the type.")
  )
  const label = type?.name ?? "No type"

  return (
    <TypeMenu
      types={types}
      value={activity.typeId}
      workspaceSlug={workspace.slug}
      onChange={(typeId) => changeType.mutate({ id: activity.id, typeId })}
      trigger={
        <button
          type="button"
          aria-label={`Type: ${label}`}
          className={className}
        >
          <TypeIcon color={type?.color ?? null} icon={type?.icon ?? null} />
          <span
            className={cn("flex-1 truncate", !type && "text-muted-foreground")}
          >
            {label}
          </span>
        </button>
      }
    />
  )
}

function ActivityFields({
  activity,
  workspace,
  className,
}: {
  activity: ActivityRow
  workspace: Workspace
  className?: string
}) {
  const { type } = useActivityType(activity, workspace.slug)
  const { data: library = [] } = useQuery(
    activityFieldLibraryQuery(workspace.slug)
  )
  const setField = useSetActivityField(workspace.slug, (error) =>
    toast.error(getUserFacingErrorMessage(error))
  )
  const offline = useIsOffline()
  const typeFields = type?.fields ?? []
  const onType = new Set(typeFields.map((field) => field.id))
  const otherFields = library.filter(
    (field) => !onType.has(field.id) && field.id in activity.fields
  )
  if (typeFields.length === 0 && otherFields.length === 0) return null

  const input = (field: ActivityFieldRow) => (
    <FieldInput
      key={field.id}
      field={field}
      value={activity.fields[field.id]}
      timezone={workspace.timezone}
      layout="stacked"
      commitOnBlur
      onChange={(value) =>
        setField.mutate({ id: activity.id, fieldId: field.id, value })
      }
    />
  )

  return (
    <section
      aria-label={type ? `${type.name} fields` : "Fields"}
      className={cn("flex flex-col gap-3", className)}
    >
      <fieldset
        disabled={offline}
        className="contents [&_button:disabled]:opacity-60"
      >
        {typeFields.map(input)}
        {typeFields.length > 0 && otherFields.length > 0 ? (
          <hr className="border-border" />
        ) : null}
        {otherFields.map(input)}
      </fieldset>
    </section>
  )
}

export { ActivityFields, TypeControl, useActivityType }

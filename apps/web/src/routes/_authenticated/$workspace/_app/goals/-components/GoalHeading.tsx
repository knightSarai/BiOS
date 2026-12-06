import { useAtom, useSetAtom } from "jotai"
import { GoalIcon } from "@/goals/components/GoalIcon"
import { newGoalAtom } from "@/goals/ui-state"
import { useSaveGoalTitle, useSetGoalDescription } from "@/data/goal-mutations"
import type { GoalRow } from "@knight-os/data/schema"
import { cn } from "@/lib/utils"
import { iconPickerAtom } from "@/notebook/components/atoms"
import { offlineActionProps, useIsOffline } from "@/data/connection"

type GoalHeadingProps = {
  goal: GoalRow
  workspaceSlug: string
}

const fieldClassName =
  "field-sizing-content w-full resize-none rounded-md bg-transparent px-1.5 outline-none placeholder:text-muted-foreground hover:bg-accent/50 focus-visible:bg-accent/50"

const singleLine = (value: string) => value.replace(/\s*\n\s*/g, " ").trim()

type Save = (value: string) => void

const commit = (
  field: HTMLTextAreaElement,
  normalize: (value: string) => string,
  save: Save
) => {
  const value = normalize(field.value)
  field.value = value
  if (value === field.defaultValue) return
  field.defaultValue = value
  save(value)
}

// React fires no blur for a field that unmounts while focused, so leaving the
// page mid-edit saves through the ref's cleanup too.
const savedOnUnmount =
  (normalize: (value: string) => string, save: Save) =>
  (field: HTMLTextAreaElement) =>
  () =>
    commit(field, normalize, save)

const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.nativeEvent.isComposing) return
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault()
    event.currentTarget.blur()
  }
  if (event.key === "Escape") {
    event.preventDefault()
    event.currentTarget.value = event.currentTarget.defaultValue
    event.currentTarget.blur()
  }
}

function GoalHeading({ goal, workspaceSlug }: GoalHeadingProps) {
  const saveTitle = useSaveGoalTitle(workspaceSlug, goal.id)
  const setDescription = useSetGoalDescription(workspaceSlug, goal.id)
  const setIconPicker = useSetAtom(iconPickerAtom)
  const [newGoal, setNewGoal] = useAtom(newGoalAtom)
  const offline = useIsOffline()
  const saveDescription = (value: string) =>
    setDescription.mutate(value === "" ? null : value)
  const trim = (value: string) => value.trim()

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-1.5">
        <button
          type="button"
          aria-label="Change icon"
          {...offlineActionProps(offline)}
          onClick={(event) =>
            setIconPicker({
              target: { kind: "goal", id: goal.id },
              anchor: event.currentTarget,
            })
          }
          className="mt-1 -ml-1 flex size-8 shrink-0 items-center justify-center rounded-md text-[22px] hover:bg-accent max-md:-mt-1 max-md:-ml-2.5 max-md:size-11"
        >
          <GoalIcon icon={goal.icon} className="size-6" />
        </button>
        {/* Keyed by the saved value: React leaves a mounted field's text alone when it changes. */}
        <textarea
          key={`title:${goal.title}`}
          ref={savedOnUnmount(singleLine, saveTitle.mutate)}
          aria-label="Goal title"
          readOnly={offline}
          rows={1}
          dir="auto"
          autoFocus={newGoal === goal.id}
          onFocus={() => setNewGoal(null)}
          defaultValue={goal.title}
          placeholder="Untitled goal"
          onKeyDown={onKeyDown}
          onBlur={(event) =>
            commit(event.currentTarget, singleLine, saveTitle.mutate)
          }
          className={cn(
            fieldClassName,
            "py-0.5 text-2xl font-semibold tracking-tight md:text-3xl"
          )}
        />
      </div>
      <textarea
        key={`description:${goal.description ?? ""}`}
        ref={savedOnUnmount(trim, saveDescription)}
        aria-label="Description"
        readOnly={offline}
        rows={1}
        dir="auto"
        defaultValue={goal.description ?? ""}
        placeholder="Add description"
        onKeyDown={onKeyDown}
        onBlur={(event) => commit(event.currentTarget, trim, saveDescription)}
        className={cn(
          fieldClassName,
          "ml-[40px] w-[calc(100%-40px)] py-1 text-[15px] leading-relaxed md:ml-[34px] md:w-[calc(100%-34px)]"
        )}
      />
    </div>
  )
}

export { GoalHeading }

import { useNavigate } from "@tanstack/react-router"
import { atom, useAtom } from "jotai"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useDeleteActivityType } from "@/data/activity-type-mutations"
import { OFFLINE_ACTION_MESSAGE, useIsOffline } from "@/data/connection"

const deleteTypeOpenAtom = atom(false)

function DeleteTypeDialog({
  type,
  subtypes,
  activityCount,
  workspace,
}: {
  type: { id: string; name: string }
  subtypes: { name: string }[]
  activityCount: number
  workspace: { slug: string }
}) {
  const [open, setOpen] = useAtom(deleteTypeOpenAtom)
  const navigate = useNavigate()
  const deleteType = useDeleteActivityType(workspace.slug)
  const offline = useIsOffline()

  const confirm = async () => {
    setOpen(false)
    try {
      await deleteType.mutateAsync(type.id)
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : `Couldn't delete ${type.name}.`
      )
      return
    }
    toast.success(`Deleted ${type.name}`)
    await navigate({
      to: "/$workspace/settings/activity-types",
      params: { workspace: workspace.slug },
    })
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="outline"
        className="self-start text-destructive"
        onClick={() => setOpen(true)}
      >
        Delete type
      </Button>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {type.name}?</DialogTitle>
          <DialogDescription>
            {subtypes.length > 0
              ? `Move or delete its subtypes first: ${subtypes.map((subtype) => subtype.name).join(", ")}.`
              : activityCount === 0
                ? "No activity uses this type."
                : `${activityCount === 1 ? "1 activity" : `${activityCount} activities`} will have no type. Their field values stay.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            Cancel
          </DialogClose>
          <Button
            variant="destructive"
            disabled={subtypes.length > 0 || offline}
            title={offline ? OFFLINE_ACTION_MESSAGE : undefined}
            onClick={() => void confirm()}
          >
            Delete type
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { DeleteTypeDialog }

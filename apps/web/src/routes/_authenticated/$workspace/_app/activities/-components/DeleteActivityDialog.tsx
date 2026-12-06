import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { atom, useAtom } from "jotai"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  useDeleteActivity,
  useRestoreActivity,
} from "@/data/activity-mutations"
import { useDeleteFolder, useRestoreDeleted } from "@/data/notebook-mutations"
import { entityDocumentsQuery } from "@/data/notebook-queries"
import { offlineActionProps, useIsOffline } from "@/data/connection"

const deleteActivityDialogOpenAtom = atom<string | null>(null)
const deleteFolderTooAtom = atom(false)

type DeleteActivityDialogProps = {
  activityId: string
  activityKey: string
  workspace: { slug: string }
}

function DeleteActivityDialog({
  activityId,
  activityKey,
  workspace,
}: DeleteActivityDialogProps) {
  const [openFor, setOpenFor] = useAtom(deleteActivityDialogOpenAtom)
  const open = openFor === activityId
  const [deleteFolderToo, setDeleteFolderToo] = useAtom(deleteFolderTooAtom)
  const setOpen = (next: boolean) => {
    setOpenFor(next ? activityId : null)
    if (!next) setDeleteFolderToo(false)
  }
  const navigate = useNavigate()
  const remove = useDeleteActivity(workspace.slug, activityId)
  const restoreActivity = useRestoreActivity(workspace.slug)
  const offline = useIsOffline()
  const deleteFolder = useDeleteFolder(workspace.slug)
  const restoreFolder = useRestoreDeleted(workspace.slug)
  const { data: documents } = useQuery({
    ...entityDocumentsQuery(workspace.slug, {
      kind: "activity",
      id: activityId,
    }),
    enabled: open,
  })
  const folder = documents?.folder ?? null
  const documentCount = documents?.inFolder.length ?? 0

  const removeFolder = (folderId: string | null) =>
    folderId ? deleteFolder.mutateAsync(folderId) : Promise.resolve(null)

  const announce = (
    folderSnapshot: Awaited<ReturnType<typeof removeFolder>>
  ) => {
    if (!folderSnapshot) {
      toast.success(`Deleted ${activityKey}`, {
        action: {
          label: "Undo",
          onClick: () => restoreActivity.mutate(activityId),
        },
      })
      return
    }
    toast.success(`Deleted ${activityKey} and its folder`, {
      action: {
        label: "Undo",
        onClick: () => {
          restoreActivity.mutate(activityId)
          restoreFolder.mutate({ kind: "folder", id: folderSnapshot.id })
        },
      },
    })
  }

  const confirm = async () => {
    setOpen(false)
    const folderToDelete = deleteFolderToo ? (folder?.id ?? null) : null
    await navigate({
      to: "/$workspace/activities",
      params: { workspace: workspace.slug },
    })
    try {
      const deleted = await remove.mutateAsync()
      const folderSnapshot = await removeFolder(folderToDelete)
      if (deleted) announce(folderSnapshot)
    } catch {
      toast.error(`Couldn't delete ${activityKey}.`)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {activityKey}?</DialogTitle>
          <DialogDescription>
            This deletes the activity and its sub-activities. Lines in documents
            that point to it will show it as deleted.
          </DialogDescription>
        </DialogHeader>
        {folder ? (
          <label className="flex items-start gap-2.5 rounded-md border p-3 text-sm">
            <Checkbox
              checked={deleteFolderToo}
              onCheckedChange={(checked) =>
                setDeleteFolderToo(checked === true)
              }
              className="mt-0.5"
            />
            <span className="flex flex-col gap-0.5">
              <span>Also delete its documents folder</span>
              <span className="text-xs text-muted-foreground">
                {documentCount === 1
                  ? "1 document"
                  : `${documentCount} documents`}{" "}
                in Notebook / {documents?.folderPath.join(" / ")}. Unticked, the
                folder stays in the notebook.
              </span>
            </span>
          </label>
        ) : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            Cancel
          </DialogClose>
          <Button
            variant="destructive"
            {...offlineActionProps(offline)}
            onClick={confirm}
          >
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { DeleteActivityDialog, deleteActivityDialogOpenAtom }

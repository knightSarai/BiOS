import { createFileRoute } from "@tanstack/react-router"
import { NotebookPen } from "lucide-react"
import { ROOT_FOLDER_ID } from "@knight-os/data/domain"
import { notebookTreeQuery } from "@/data/notebook-queries"
import { FolderPage } from "@/notebook/components/FolderPage"

export const Route = createFileRoute(
  "/_authenticated/$workspace/_app/notebook/"
)({
  staticData: { crumb: { label: "Notebook", icon: NotebookPen } },
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(
      notebookTreeQuery(context.workspace.slug)
    ),
  component: NotebookPage,
})

function NotebookPage() {
  const { workspace } = Route.useRouteContext()
  return (
    <FolderPage
      workspace={{
        slug: workspace.slug,
        timezone: workspace.settings.timezone,
      }}
      folderId={ROOT_FOLDER_ID}
    />
  )
}

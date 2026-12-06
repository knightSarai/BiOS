import { createFileRoute } from "@tanstack/react-router"
import { CalendarDays } from "lucide-react"
import { now, toLocalDate } from "@knight-os/core"
import { uuidV7 } from "@knight-os/data/domain"
import { dataKeys } from "@/data/keys"
import { documentQuery, notebookTreeQuery } from "@/data/notebook-queries"
import { DocumentView } from "@/notebook/components/DocumentView"
import { dataClient } from "@/trpc/data-client"

export const Route = createFileRoute("/_authenticated/$workspace/_app/today")({
  ssr: false,
  staticData: { crumb: { label: "Today", icon: CalendarDays } },
  loader: async ({ context }) => {
    const workspace = context.workspace
    const today = toLocalDate(now(), workspace.settings.timezone)
    const note = await dataClient.notebook.ensureDailyNote.mutate({
      workspace: workspace.slug,
      date: today,
      format: {
        dateOrder: workspace.settings.dateOrder,
        dateSeparator: workspace.settings.dateSeparator,
      },
      documentId: uuidV7(),
    })
    const documentId = note.id
    context.queryClient.setQueryData(
      documentQuery(workspace.slug, documentId).queryKey,
      note
    )
    await context.queryClient.invalidateQueries({
      queryKey: dataKeys.notebook(workspace.slug),
    })
    await context.queryClient.ensureQueryData(notebookTreeQuery(workspace.slug))
    return { documentId }
  },
  component: TodayPage,
})

function TodayPage() {
  const { workspace } = Route.useRouteContext()
  const { documentId } = Route.useLoaderData()

  return (
    <DocumentView
      key={documentId}
      workspace={{
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        timezone: workspace.settings.timezone,
      }}
      documentId={documentId}
    />
  )
}

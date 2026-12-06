import { useSuspenseQuery } from "@tanstack/react-query"
import { useLocation, useRouter } from "@tanstack/react-router"
import { useActivityBridge } from "@/activities/use-activity-bridge"
import { NotFound } from "@/components/common/NotFound"
import { EntityFilesPanel } from "@/files/components/EntityFilesPanel"
import { DocumentEditor } from "@/editor/components/DocumentEditor"
import { documentQuery } from "@/data/notebook-queries"
import { Page } from "@layout/content/Page"
import { DocumentDetails } from "./DocumentDetails"
import { PageIconButton } from "./PageIconButton"
import { useMentionBridge } from "./use-mention-bridge"

const BLOCK_HASH_PREFIX = "block-"

type DocumentViewProps = {
  workspace: { id: string; name: string; slug: string; timezone: string }
  documentId: string
}

function DocumentView({ workspace, documentId }: DocumentViewProps) {
  const router = useRouter()
  const hash = useLocation({ select: (location) => location.hash })
  const { data: document } = useSuspenseQuery(
    documentQuery(workspace.slug, documentId)
  )
  const activities = useActivityBridge(workspace, {
    kind: "document",
    documentId,
  })
  const mentions = useMentionBridge(workspace)
  if (!document) {
    return (
      <NotFound className="flex-1 py-20">
        <NotFound.Title>Document not found</NotFound.Title>
        <NotFound.Description>
          It may have been deleted, or it lives on another device.
        </NotFound.Description>
      </NotFound>
    )
  }

  const blockLink = (blockId: string) => {
    const { href } = router.buildLocation({
      to: "/$workspace/documents/$documentId",
      params: { workspace: workspace.slug, documentId },
      hash: `${BLOCK_HASH_PREFIX}${blockId}`,
    })
    return new URL(href, globalThis.document.baseURI).href
  }

  const detailsWorkspace = {
    slug: workspace.slug,
    timezone: workspace.timezone,
  }

  return (
    <Page.Layout>
      <Page.ScrollArea>
        <div className="mx-auto flex w-full max-w-5xl gap-10 px-4 pt-8 pb-16 md:px-16 md:pt-14">
          <div className="group/page min-w-0 flex-1">
            <PageIconButton
              target={{ kind: "document", id: documentId }}
              icon={document.icon}
            />
            <DocumentEditor
              height="page"
              key={documentId}
              workspace={workspace.slug}
              workspaceId={workspace.id}
              owner={{ kind: "document", id: documentId }}
              focusBlockId={
                hash.startsWith(BLOCK_HASH_PREFIX)
                  ? hash.slice(BLOCK_HASH_PREFIX.length)
                  : undefined
              }
              blockLink={blockLink}
              activities={activities}
              mentions={mentions}
              titleAccessory={
                <div className="lg:hidden">
                  <DocumentDetails
                    documentId={documentId}
                    workspace={detailsWorkspace}
                    compact
                  />
                </div>
              }
            />
            <EntityFilesPanel
              owner={{ kind: "document", id: documentId }}
              workspace={{ id: workspace.id, slug: workspace.slug }}
              className="mt-6 border-t pt-4 lg:hidden"
            />
          </div>
          <aside
            aria-label="Document details"
            className="w-64 shrink-0 max-lg:hidden lg:sticky lg:top-14 lg:self-start"
          >
            <DocumentDetails
              documentId={documentId}
              workspace={detailsWorkspace}
            />
            <EntityFilesPanel
              owner={{ kind: "document", id: documentId }}
              workspace={{ id: workspace.id, slug: workspace.slug }}
              className="mt-5 border-t pt-4"
            />
          </aside>
        </div>
      </Page.ScrollArea>
    </Page.Layout>
  )
}

export { DocumentView }

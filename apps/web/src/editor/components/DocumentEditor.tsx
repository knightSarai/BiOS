import { useCallback, useId, useMemo } from "react"
import { createPortal } from "react-dom"
import { useMediaQuery } from "@base-ui/react/unstable-use-media-query"
import { useQueryClient } from "@tanstack/react-query"
import { useStore } from "jotai"
import { toast } from "sonner"
import type { ContentOwner } from "@knight-os/data/schema"
import { invalidateDerived } from "@/data/content"
import { useFileBridge } from "@/files/use-file-bridge"
import type { ActivityBridge } from "../activity-bridge"
import type { MentionBridge } from "../mention-bridge"
import { mountEditor, type EditorHeight } from "../mount-editor"
import { DocumentOutline } from "./DocumentOutline"
import { createEditorAtoms } from "./editor-atoms"
import { editorCallbacks } from "./editor-callbacks"
import { EditorSurface } from "./EditorSurface"
import { createMentionHoverAtom } from "./MentionPreview"
import { MobileEditorBar } from "./MobileEditorBar"
import { SelectionToolbar } from "./SelectionToolbar"

type DocumentEditorProps = {
  workspace: string
  workspaceId: string
  owner: ContentOwner
  focusBlockId?: string
  blockLink: (blockId: string) => string
  activities: ActivityBridge
  mentions?: MentionBridge
  titleAccessory?: React.ReactNode
  height: EditorHeight
}

const NEWER_VERSION_MESSAGE =
  "This page was saved by a newer version of the app. Reload to edit it."

function DocumentEditor({
  workspace,
  workspaceId,
  owner,
  focusBlockId,
  blockLink,
  activities,
  mentions,
  titleAccessory,
  height,
}: DocumentEditorProps) {
  const store = useStore()
  const queryClient = useQueryClient()
  const files = useFileBridge({ slug: workspace, id: workspaceId })
  const slashMenuId = useId()
  const coarsePointer = useMediaQuery("(pointer: coarse)", { noSsr: true })
  // The atoms hold this editor's UI state, so each instance needs its own set.
  const atoms = useMemo(() => createEditorAtoms(), [])
  const mentionHoverAtom = useMemo(() => createMentionHoverAtom(), [])
  const mentionMenuId = useId()
  const callbacks = editorCallbacks(store, atoms)
  const hasTitleAccessory = titleAccessory !== undefined
  // ProseMirror keeps the widget only while it is handed the same DOM node.
  const titleAccessoryElement = useMemo(
    () => (hasTitleAccessory ? document.createElement("div") : null),
    [hasTitleAccessory]
  )
  const ownerKind = owner.kind
  const ownerId = owner.id
  // A new ref callback on every render would destroy and remount the editor, and with it the
  // body's connection to the server.
  const mountRef = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return
      const { closeDrawing, onOpenDrawing, onRequestLink, onState } =
        editorCallbacks(store, atoms)
      const unmount = mountEditor({
        element,
        workspace,
        owner: { kind: ownerKind, id: ownerId },
        focusBlockId,
        slashMenuId,
        titleAccessory: titleAccessoryElement,
        onDerivedChange: () =>
          void invalidateDerived(queryClient, workspace, {
            kind: ownerKind,
            id: ownerId,
          }),
        // An open drawing is bound to the live doc, which the preview no longer edits.
        onNewerVersion: () => {
          closeDrawing()
          toast.warning(NEWER_VERSION_MESSAGE, { id: NEWER_VERSION_MESSAGE })
        },
        activities,
        mentions,
        files,
        height,
        onError: (message) => toast.error(message),
        onOpenDrawing,
        onState,
        onRequestLink,
      })
      return () => {
        closeDrawing()
        unmount()
      }
    },
    [
      workspace,
      ownerKind,
      ownerId,
      focusBlockId,
      slashMenuId,
      titleAccessoryElement,
      queryClient,
      activities,
      mentions,
      files,
      height,
      store,
      atoms,
    ]
  )

  return (
    <>
      {/* Outside the relative wrapper so it positions against Page.Layout and sits at the pane's left edge. */}
      <DocumentOutline atoms={atoms} />
      <EditorSurface
        atoms={atoms}
        mentionHoverAtom={mentionHoverAtom}
        slashMenuId={slashMenuId}
        mentionMenuId={mentionMenuId}
        mentions={mentions}
        onDrawingClosed={callbacks.releaseDrawing}
        toolbar={
          coarsePointer ? (
            <MobileEditorBar
              atoms={atoms}
              blockLink={blockLink}
              activities={activities}
            />
          ) : (
            <SelectionToolbar atoms={atoms} activities={activities} />
          )
        }
      >
        <div ref={mountRef} />
        {titleAccessoryElement
          ? createPortal(titleAccessory, titleAccessoryElement)
          : null}
      </EditorSurface>
    </>
  )
}

export { DocumentEditor }

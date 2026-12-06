import { useCallback, useId, useMemo } from "react"
import { createPortal } from "react-dom"
import { useMediaQuery } from "@base-ui/react/unstable-use-media-query"
import { useQueryClient } from "@tanstack/react-query"
import { useStore } from "jotai"
import { toast } from "sonner"
import type { ContentOwner } from "@knight-os/data/schema"
import { invalidateDerived } from "@/data/content"
import { DrawingEditorDialog } from "@/drawing/components/DrawingEditorDialog"
import { createDrawingEditor } from "@/drawing/drawing-editor"
import type { ActivityBridge } from "../activity-bridge"
import type { MentionBridge } from "../mention-bridge"
import { activeLinkHref, isInTitle } from "../commands"
import { mountEditor, type EditorHeight } from "../mount-editor"
import { DocumentOutline } from "./DocumentOutline"
import { createEditorAtoms } from "./editor-atoms"
import { MentionMenu } from "./MentionMenu"
import { createMentionHoverAtom, MentionPreview } from "./MentionPreview"
import { MobileEditorBar } from "./MobileEditorBar"
import { SelectionToolbar } from "./SelectionToolbar"
import { SlashMenu } from "./SlashMenu"

type DocumentEditorProps = {
  workspace: string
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
  const slashMenuId = useId()
  const coarsePointer = useMediaQuery("(pointer: coarse)", { noSsr: true })
  // The atoms hold this editor's UI state, so each instance needs its own set.
  const atoms = useMemo(() => createEditorAtoms(), [])
  const mentionHoverAtom = useMemo(() => createMentionHoverAtom(), [])
  const mentionMenuId = useId()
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
          store.get(atoms.drawingEditor)?.destroy()
          store.set(atoms.drawingEditor, null)
          store.set(atoms.drawingOpen, false)
          toast.warning(NEWER_VERSION_MESSAGE, { id: NEWER_VERSION_MESSAGE })
        },
        activities,
        mentions,
        height,
        onError: (message) => toast.error(message),
        onOpenDrawing: (drawingId, ydoc) => {
          store.get(atoms.drawingEditor)?.destroy()
          store.set(
            atoms.drawingEditor,
            createDrawingEditor(ydoc, drawingId, store, atoms.drawingStyle)
          )
          store.set(atoms.drawingOpen, true)
        },
        onState: (snapshot) => store.set(atoms.snapshot, snapshot),
        onRequestLink: () => {
          const snapshot = store.get(atoms.snapshot)
          if (!snapshot || isInTitle(snapshot.state)) return
          const href = activeLinkHref(snapshot.state)
          if (snapshot.state.selection.empty && href === null) return
          store.set(atoms.linkDraft, href ?? "")
        },
      })
      return () => {
        store.get(atoms.drawingEditor)?.destroy()
        store.set(atoms.drawingEditor, null)
        store.set(atoms.drawingOpen, false)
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
      height,
      store,
      atoms,
    ]
  )

  // The editor stays mounted until the dialog's exit animation finishes.
  const releaseDrawing = () => {
    store.get(atoms.drawingEditor)?.destroy()
    store.set(atoms.drawingEditor, null)
    store.get(atoms.snapshot)?.view.focus()
  }

  return (
    <>
      {/* Outside the relative wrapper so it positions against Page.Layout and sits at the pane's left edge. */}
      <DocumentOutline atoms={atoms} />
      <div
        className="relative"
        onMouseLeave={() => store.set(mentionHoverAtom, null)}
        onMouseOver={(event) => {
          const chip =
            event.target instanceof Element
              ? event.target.closest("[data-mention-id]")
              : null
          const current = store.get(mentionHoverAtom)
          if (chip instanceof HTMLElement && chip.dataset.mentionId) {
            if (current?.anchor !== chip) {
              store.set(mentionHoverAtom, {
                documentId: chip.dataset.mentionId,
                anchor: chip,
              })
            }
          } else if (current) {
            store.set(mentionHoverAtom, null)
          }
        }}
      >
        <div ref={mountRef} />
        {titleAccessoryElement
          ? createPortal(titleAccessory, titleAccessoryElement)
          : null}
        <SlashMenu atoms={atoms} menuId={slashMenuId} />
        {mentions ? (
          <>
            <MentionMenu
              atoms={atoms}
              bridge={mentions}
              menuId={mentionMenuId}
            />
            <MentionPreview hoverAtom={mentionHoverAtom} bridge={mentions} />
          </>
        ) : null}
        <DrawingEditorDialog
          editorAtom={atoms.drawingEditor}
          openAtom={atoms.drawingOpen}
          onClosed={releaseDrawing}
        />
        {coarsePointer ? (
          <MobileEditorBar
            atoms={atoms}
            blockLink={blockLink}
            activities={activities}
          />
        ) : (
          <SelectionToolbar atoms={atoms} activities={activities} />
        )}
      </div>
    </>
  )
}

export { DocumentEditor }

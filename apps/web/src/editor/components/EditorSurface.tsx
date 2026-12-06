import { useStore } from "jotai"
import { DrawingEditorDialog } from "@/drawing/components/DrawingEditorDialog"
import type { MentionBridge } from "../mention-bridge"
import type { EditorAtoms } from "./editor-atoms"
import { MentionMenu } from "./MentionMenu"
import { MentionPreview, type createMentionHoverAtom } from "./MentionPreview"
import { SlashMenu } from "./SlashMenu"

type EditorSurfaceProps = {
  atoms: EditorAtoms
  mentionHoverAtom: ReturnType<typeof createMentionHoverAtom>
  slashMenuId: string
  mentionMenuId: string
  mentions?: MentionBridge
  onDrawingClosed: () => void
  toolbar: React.ReactNode
  children: React.ReactNode
}

// The menus, previews and dialogs every editor shows around its mounted view.
function EditorSurface({
  atoms,
  mentionHoverAtom,
  slashMenuId,
  mentionMenuId,
  mentions,
  onDrawingClosed,
  toolbar,
  children,
}: EditorSurfaceProps) {
  const store = useStore()
  return (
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
      {children}
      <SlashMenu atoms={atoms} menuId={slashMenuId} />
      {mentions ? (
        <>
          <MentionMenu atoms={atoms} bridge={mentions} menuId={mentionMenuId} />
          <MentionPreview hoverAtom={mentionHoverAtom} bridge={mentions} />
        </>
      ) : null}
      <DrawingEditorDialog
        editorAtom={atoms.drawingEditor}
        openAtom={atoms.drawingOpen}
        onClosed={onDrawingClosed}
      />
      {toolbar}
    </div>
  )
}

export { EditorSurface }

import { useCallback, useId, useMemo } from "react"
import { useStore } from "jotai"
import { useDraftActivityBridge } from "@/activities/use-activity-bridge"
import { fileUploadsAtom, type FileUploadStatus } from "@/files/upload-store"
import { useFileBridge } from "@/files/use-file-bridge"
import { useMentionBridge } from "@/notebook/components/use-mention-bridge"
import { mountDraftEditor } from "../mount-draft-editor"
import { createEditorAtoms } from "./editor-atoms"
import { editorCallbacks } from "./editor-callbacks"
import { EditorSurface } from "./EditorSurface"
import { createMentionHoverAtom } from "./MentionPreview"
import { SelectionToolbar } from "./SelectionToolbar"

type DraftEditorWorkspace = { slug: string; id: string; timezone: string }

type DraftEditorHandle = {
  // Null when the body is empty.
  encodeContent: (title: string) => string | null
  hasContent: () => boolean
  hasUploadingFiles: () => boolean
  hasErroredFiles: () => boolean
  insertFiles: (files: File[]) => boolean
  focus: () => void
  reset: () => void
}

type DraftEditorProps = {
  workspace: DraftEditorWorkspace
  handleRef: React.RefObject<DraftEditorHandle | null>
  label: string
  placeholder: string
}

// A rich body for something that doesn't exist yet: it stays on this device until the form
// that holds it creates its owner with it.
function DraftEditor({
  workspace,
  handleRef,
  label,
  placeholder,
}: DraftEditorProps) {
  const store = useStore()
  const files = useFileBridge({ slug: workspace.slug, id: workspace.id })
  const mentions = useMentionBridge({
    slug: workspace.slug,
    timezone: workspace.timezone,
  })
  const activities = useDraftActivityBridge({ slug: workspace.slug })
  const slashMenuId = useId()
  const mentionMenuId = useId()
  // The atoms hold this editor's UI state, so each instance needs its own set.
  const atoms = useMemo(() => createEditorAtoms(), [])
  const mentionHoverAtom = useMemo(() => createMentionHoverAtom(), [])
  const callbacks = editorCallbacks(store, atoms)

  // A new ref callback on every render would remount the editor and lose the draft.
  const mountRef = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return
      const { closeDrawing, onOpenDrawing, onRequestLink, onState } =
        editorCallbacks(store, atoms)
      const draft = mountDraftEditor({
        element,
        slashMenuId,
        label,
        placeholder,
        activities,
        mentions,
        files,
        onOpenDrawing,
        onRequestLink,
        onState,
      })
      const hasUploadIn = (status: FileUploadStatus) => {
        const uploads = store.get(fileUploadsAtom)
        return draft.fileIds().some((id) => uploads[id]?.status === status)
      }
      handleRef.current = {
        encodeContent: draft.encodeContent,
        hasContent: draft.hasContent,
        hasUploadingFiles: () => hasUploadIn("uploading"),
        hasErroredFiles: () => hasUploadIn("error"),
        insertFiles: draft.insertFiles,
        focus: draft.focus,
        reset: () => {
          closeDrawing()
          draft.reset()
        },
      }
      return () => {
        handleRef.current = null
        closeDrawing()
        draft.destroy()
      }
    },
    [
      store,
      atoms,
      slashMenuId,
      label,
      placeholder,
      activities,
      mentions,
      files,
      handleRef,
    ]
  )

  return (
    <EditorSurface
      atoms={atoms}
      mentionHoverAtom={mentionHoverAtom}
      slashMenuId={slashMenuId}
      mentionMenuId={mentionMenuId}
      mentions={mentions}
      onDrawingClosed={callbacks.releaseDrawing}
      toolbar={<SelectionToolbar atoms={atoms} activities={activities} />}
    >
      <div
        ref={mountRef}
        className="[&_[data-title]]:hidden"
        data-testid="draft-editor"
      />
    </EditorSurface>
  )
}

export { DraftEditor }
export type { DraftEditorHandle, DraftEditorWorkspace }

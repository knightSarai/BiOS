import type { createStore } from "jotai"
import type * as Y from "yjs"
import { createDrawingEditor } from "@/drawing/drawing-editor"
import { activeLinkHref, isInTitle } from "../commands"
import type { EditorAtoms, EditorSnapshot } from "./editor-atoms"

type Store = ReturnType<typeof createStore>

// The callbacks a mounted editor reports through, writing into its own atoms.
const editorCallbacks = (store: Store, atoms: EditorAtoms) => {
  const closeDrawing = () => {
    store.get(atoms.drawingEditor)?.destroy()
    store.set(atoms.drawingEditor, null)
    store.set(atoms.drawingOpen, false)
  }
  return {
    closeDrawing,
    // The editor stays mounted until the dialog's exit animation finishes.
    releaseDrawing: () => {
      store.get(atoms.drawingEditor)?.destroy()
      store.set(atoms.drawingEditor, null)
      store.get(atoms.snapshot)?.view.focus()
    },
    onOpenDrawing: (drawingId: string, ydoc: Y.Doc) => {
      store.get(atoms.drawingEditor)?.destroy()
      store.set(
        atoms.drawingEditor,
        createDrawingEditor(ydoc, drawingId, store, atoms.drawingStyle)
      )
      store.set(atoms.drawingOpen, true)
    },
    onState: (snapshot: EditorSnapshot | null) =>
      store.set(atoms.snapshot, snapshot),
    onRequestLink: () => {
      const snapshot = store.get(atoms.snapshot)
      if (!snapshot || isInTitle(snapshot.state)) return
      const href = activeLinkHref(snapshot.state)
      if (snapshot.state.selection.empty && href === null) return
      store.set(atoms.linkDraft, href ?? "")
    },
  }
}

export { editorCallbacks }

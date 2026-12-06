import { bytesToBase64 } from "@knight-os/data/content"
import { stampSchemaVersion } from "@knight-os/editor-core"
import type { Node } from "prosemirror-model"
import {
  Plugin,
  Selection,
  TextSelection,
  type EditorState,
} from "prosemirror-state"
import * as Y from "yjs"
import { diagramPreviewsOf, pruneDiagramPreviews } from "./diagram-previews"
import { replaceTitleInDoc, seedDocument } from "./document-content"
import { startAndInsert } from "./file-drop-plugin"
import {
  bindEditorView,
  PRUNE_DELAY_MS,
  trackFileIds,
  type EditorViewOptions,
} from "./mount-editor"
import { nodes } from "./schema"

type DraftEditorOptions = Omit<
  EditorViewOptions,
  "height" | "titleAccessory"
> & {
  label: string
  placeholder: string
}

const bodyStartOf = (doc: Node) => doc.child(0).nodeSize

const isInTitle = (state: EditorState) =>
  state.selection.$from.parent.type === nodes.title

// The form has its own title field, so the body's title paragraph stays hidden and the
// selection never lands in it, from ArrowUp, Backspace at the start or a click.
const titleGuardPlugin = new Plugin({
  appendTransaction(_transactions, _oldState, state) {
    if (!isInTitle(state)) return null
    const $start = state.doc.resolve(bodyStartOf(state.doc))
    const { selection } = state
    const next = selection.empty
      ? Selection.near($start, 1)
      : TextSelection.between($start, selection.$to)
    return state.tr.setSelection(next)
  },
})

const isBlankParagraph = (node: Node) => {
  if (node.type !== nodes.paragraph) return false
  let blank = true
  node.forEach((child) => {
    if (!child.isText || child.text?.trim()) blank = false
  })
  return blank
}

// Blank paragraphs alone are no notes; text, a mention, a file or a drawing is.
const bodyHasContent = (doc: Node) => {
  for (let index = 1; index < doc.childCount; index += 1) {
    if (!isBlankParagraph(doc.child(index))) return true
  }
  return false
}

const fileIdsOf = (doc: Node) => {
  const ids: string[] = []
  doc.descendants((node) => {
    if (node.type === nodes.image || node.type === nodes.file) {
      const fileId: unknown = node.attrs.fileId
      if (typeof fileId === "string" && fileId) ids.push(fileId)
    }
    return !node.isTextblock
  })
  return ids
}

// The whole draft as one update, its title paragraph holding the activity's title.
const encodeDraft = (ydoc: Y.Doc, title: string) => {
  const scratch = new Y.Doc()
  try {
    Y.applyUpdateV2(scratch, Y.encodeStateAsUpdateV2(ydoc))
    replaceTitleInDoc(scratch, title)
    return bytesToBase64(Y.encodeStateAsUpdateV2(scratch))
  } finally {
    scratch.destroy()
  }
}

// A body written before its activity exists: a local Y.Doc that reaches the server only as
// part of creating the activity, so nothing loads or saves while the form is open.
const mountDraftEditor = (options: DraftEditorOptions) => {
  let disposed = false
  let pruneTimer: ReturnType<typeof setTimeout> | undefined

  const open = () => {
    const ydoc = new Y.Doc()
    seedDocument(ydoc)
    stampSchemaVersion(ydoc)
    const diagramPreviews = diagramPreviewsOf(ydoc)
    const bound = bindEditorView({
      ...options,
      height: "draft",
      titleAccessory: null,
      ydoc,
      diagramPreviews,
      plugins: [titleGuardPlugin],
      // Mod-Enter sends the form the draft belongs to, as it does from the form's other fields.
      onSubmit: () => bound.view.dom.closest("form")?.requestSubmit(),
      isDisposed: () => disposed,
      onDocChanged: () => {
        clearTimeout(pruneTimer)
        pruneTimer = setTimeout(() => {
          if (!bound.view.isDestroyed) {
            pruneDiagramPreviews(diagramPreviews, bound.view.state.doc)
          }
        }, PRUNE_DELAY_MS)
      },
    })
    const { view } = bound
    view.dispatch(
      view.state.tr.setSelection(
        Selection.near(view.state.doc.resolve(bodyStartOf(view.state.doc)), 1)
      )
    )
    return { ydoc, diagramPreviews, bound }
  }

  let current = open()
  const view = () => current.bound.view
  const stopFileIdTracking = trackFileIds(options.files, view)

  const close = () => {
    clearTimeout(pruneTimer)
    current.bound.destroy()
    current.ydoc.destroy()
  }

  return {
    view,
    hasContent: () => bodyHasContent(view().state.doc),
    fileIds: () => fileIdsOf(view().state.doc),
    // Null for an empty body, so the server seeds its usual titled skeleton instead.
    encodeContent: (title: string) => {
      const { doc } = view().state
      if (!bodyHasContent(doc)) return null
      pruneDiagramPreviews(current.diagramPreviews, doc)
      return encodeDraft(current.ydoc, title)
    },
    insertFiles: (files: File[]) => {
      if (!options.files || files.length === 0) return false
      const target = view()
      const inserted = startAndInsert(
        target,
        options.files,
        files,
        undefined,
        target.state.doc.content.size
      )
      target.focus()
      return inserted
    },
    focus: () => view().focus(),
    reset: () => {
      close()
      current = open()
    },
    destroy: () => {
      disposed = true
      stopFileIdTracking()
      close()
      options.onState(null)
    },
  }
}

type DraftEditor = ReturnType<typeof mountDraftEditor>

export { bodyHasContent, encodeDraft, mountDraftEditor, titleGuardPlugin }
export type { DraftEditor, DraftEditorOptions }

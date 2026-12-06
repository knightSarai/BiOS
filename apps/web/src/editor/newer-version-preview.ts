import { EditorState, type Plugin, type Transaction } from "prosemirror-state"
import { initProseMirrorDoc } from "y-prosemirror"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "./document-content"
import { schema } from "./schema"

// y-prosemirror deletes every Yjs node it can't map to this schema, so a body written by a newer
// version is read from a throwaway copy and the live doc stays exactly as the server sent it.
const previewDocOf = (ydoc: Y.Doc) => {
  const copy = new Y.Doc()
  Y.applyUpdateV2(copy, Y.encodeStateAsUpdateV2(ydoc))
  const { doc } = initProseMirrorDoc(copy.getXmlFragment(DOCUMENT_FRAGMENT), schema)
  copy.destroy()
  return doc
}

const previewStateOf = (ydoc: Y.Doc, plugins: readonly Plugin[]) =>
  EditorState.create({ schema, doc: previewDocOf(ydoc), plugins: [...plugins] })

// The preview can scroll and select but never changes the document.
const applyPreviewTransaction = (state: EditorState, tr: Transaction) =>
  tr.docChanged ? null : state.apply(tr)

export { applyPreviewTransaction, previewDocOf, previewStateOf }

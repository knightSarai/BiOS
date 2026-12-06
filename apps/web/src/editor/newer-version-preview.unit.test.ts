import {
  META_MAP,
  SCHEMA_VERSION,
  titledContentUpdate,
  versionKey,
} from "@knight-os/editor-core"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import { initProseMirrorDoc } from "y-prosemirror"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "./document-content"
import { applyPreviewTransaction, previewDocOf, previewStateOf } from "./newer-version-preview"
import { schema } from "./schema"

const FUTURE_BLOCK = "future_block"

const newerBody = () => {
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, titledContentUpdate("Boxing plan"))
  ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
  const paragraph = new Y.XmlElement("paragraph")
  paragraph.insert(0, [new Y.XmlText("Jab")])
  const future = new Y.XmlElement(FUTURE_BLOCK)
  future.insert(0, [new Y.XmlText("Only v2 knows me")])
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  fragment.insert(fragment.length, [paragraph, future])
  return ydoc
}

const blockNames = (ydoc: Y.Doc) =>
  ydoc
    .getXmlFragment(DOCUMENT_FRAGMENT)
    .toArray()
    .map((node) => (node instanceof Y.XmlElement ? node.nodeName : "text"))

describe("newer body preview", () => {
  it("binding the live doc would delete a block this version doesn't know", () => {
    const ydoc = newerBody()

    initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), schema)

    expect(blockNames(ydoc)).not.toContain(FUTURE_BLOCK)
  })

  it("shows the body from a copy and leaves the live doc untouched", () => {
    const ydoc = newerBody()
    const before = Y.encodeStateAsUpdateV2(ydoc)
    const updates = vi.fn()
    ydoc.on("update", updates)

    const doc = previewDocOf(ydoc)

    expect(doc.child(0).textContent).toBe("Boxing plan")
    expect(doc.textContent).toContain("Jab")
    expect(blockNames(ydoc).at(-1)).toBe(FUTURE_BLOCK)
    expect(Y.encodeStateAsUpdateV2(ydoc)).toEqual(before)
    expect(updates).not.toHaveBeenCalled()
  })

  it("lets the reader select but never change the document", () => {
    const state = previewStateOf(newerBody(), [])

    expect(applyPreviewTransaction(state, state.tr.insertText("x", 1))).toBeNull()
    const selected = applyPreviewTransaction(
      state,
      state.tr.setSelection(TextSelection.create(state.doc, 2))
    )
    expect(selected?.selection.from).toBe(2)
    expect(selected?.doc.eq(state.doc)).toBe(true)
  })
})

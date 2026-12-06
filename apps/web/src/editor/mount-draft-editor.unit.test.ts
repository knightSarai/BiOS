import { describe, expect, it } from "vitest"
import { TextSelection } from "prosemirror-state"
import * as Y from "yjs"
import { base64ToBytes } from "@knight-os/data/content"
import { DOCUMENT_FRAGMENT, seedDocument, titleOf } from "./document-content"
import { createView, doc, h, p, pressKey, title } from "./editor-test-utils"
import { editorKeymap } from "./keymap"
import {
  bodyHasContent,
  encodeDraft,
  titleGuardPlugin,
} from "./mount-draft-editor"
import { schema } from "./schema"

const xmlOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()

const draftDoc = (lines: string[]) => {
  const ydoc = new Y.Doc()
  seedDocument(ydoc)
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  ydoc.transact(() => {
    fragment.delete(1, 1)
    fragment.insert(
      1,
      lines.map((line) => {
        const paragraph = new Y.XmlElement("paragraph")
        paragraph.insert(0, [new Y.XmlText(line)])
        return paragraph
      })
    )
  })
  return ydoc
}

describe("bodyHasContent", () => {
  it("counts only blank paragraphs as an empty body", () => {
    expect(bodyHasContent(doc(p()))).toBe(false)
    expect(bodyHasContent(doc(p("   "), p()))).toBe(false)
    expect(bodyHasContent(doc(title("Ignored"), p()))).toBe(false)
  })

  it("counts text, headings, mentions and file blocks as content", () => {
    expect(bodyHasContent(doc(p("Warm up")))).toBe(true)
    expect(bodyHasContent(doc(p(), p("Second line")))).toBe(true)
    expect(bodyHasContent(doc(h(2, "Plan")))).toBe(true)
    const mention = schema.nodes.mention.create({
      targetKind: "document",
      targetId: "doc-1",
    })
    expect(bodyHasContent(doc(schema.node("paragraph", null, [mention])))).toBe(
      true
    )
    expect(
      bodyHasContent(doc(schema.nodes.image.create({ fileId: "f-1" })))
    ).toBe(true)
  })
})

describe("encodeDraft", () => {
  it("writes the activity's title into a copy and keeps the body", () => {
    const ydoc = draftDoc(["Three rounds", "Then stretch"])
    const decoded = new Y.Doc()
    Y.applyUpdateV2(decoded, base64ToBytes(encodeDraft(ydoc, "Sparring")))

    expect(xmlOf(decoded)).toBe(
      "<title>Sparring</title><paragraph>Three rounds</paragraph><paragraph>Then stretch</paragraph>"
    )
    expect(xmlOf(ydoc)).toMatch(/^<title><\/title>/)
  })
})

describe("titleGuardPlugin", () => {
  const bodyStart = (node: ReturnType<typeof doc>) => node.child(0).nodeSize + 1

  it("moves a cursor that lands in the hidden title to the start of the body", () => {
    const node = doc(title(""), p("Body"))
    const view = createView(node, bodyStart(node) + 2, [titleGuardPlugin])
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 1))
    )
    expect(view.state.selection.from).toBe(bodyStart(node))
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph")
    expect(titleOf(view.state.doc)).toBe("")
  })

  it("keeps Backspace at the start of the body out of the title", () => {
    const node = doc(title(""), p("Body"))
    const view = createView(node, bodyStart(node), [
      titleGuardPlugin,
      editorKeymap,
    ])
    pressKey(view, "Backspace")
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph")
    expect(view.state.doc.child(1).textContent).toBe("Body")
  })

  it("keeps a selection stretched up into the title inside the body", () => {
    const node = doc(title(""), p("Body"))
    const view = createView(node, bodyStart(node), [titleGuardPlugin])
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, 1, bodyStart(node) + 4)
      )
    )
    expect(view.state.selection.from).toBe(bodyStart(node))
    expect(view.state.selection.to).toBe(bodyStart(node) + 4)
  })
})

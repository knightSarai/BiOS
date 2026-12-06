import { titledContentUpdate } from "@knight-os/editor-core"
import type { Mark } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import { initProseMirrorDoc } from "y-prosemirror"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "./document-content"
import { schema } from "./schema"

// Another device writes link marks straight into Yjs, so they never pass parseDOM.
const remoteLinkUpdate = (href: string) => {
  const remote = new Y.Doc()
  Y.applyUpdateV2(remote, titledContentUpdate("Links"))
  const before = Y.encodeStateVector(remote)
  const text = new Y.XmlText()
  text.insert(0, "click me", { link: { href } })
  const paragraph = new Y.XmlElement("paragraph")
  paragraph.insert(0, [text])
  const fragment = remote.getXmlFragment(DOCUMENT_FRAGMENT)
  fragment.insert(fragment.length, [paragraph])
  return { base: titledContentUpdate("Links"), delta: Y.encodeStateAsUpdateV2(remote, before) }
}

const renderedLink = (href: string) => {
  const { base, delta } = remoteLinkUpdate(href)
  const ydoc = new Y.Doc()
  Y.applyUpdateV2(ydoc, base)
  Y.applyUpdateV2(ydoc, delta)
  const { doc } = initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), schema)
  const marks: Mark[] = []
  doc.descendants((node) => {
    marks.push(...node.marks.filter((mark) => mark.type === schema.marks.link))
  })
  const [mark] = marks
  if (!mark) throw new Error("No link mark")
  const toDOM = schema.marks.link.spec.toDOM
  if (!toDOM) throw new Error("No toDOM")
  return toDOM(mark, true)
}

describe("link marks synced from another device", () => {
  it.each([
    "javascript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
  ])("renders %j as inert text with no href", (href) => {
    const rendered = renderedLink(href)

    expect(rendered).toEqual(["span", {}, 0])
    expect(JSON.stringify(rendered)).not.toContain("href")
  })

  it.each(["https://example.com", "mailto:me@example.com", "/notes", "#top"])(
    "renders %j as a link",
    (href) => {
      const rendered = renderedLink(href)

      expect(Array.isArray(rendered) && rendered[0]).toBe("a")
      expect(rendered).toEqual(["a", expect.objectContaining({ href }), 0])
    }
  )
})

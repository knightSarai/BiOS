import { coreSchema } from "@knight-os/editor-core"
import { describe, expect, it } from "vitest"
import {
  prosemirrorToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "./document-content"
import { marks, schema } from "./schema"

const text = (value: string) => (value ? [schema.text(value)] : [])
const p = (value: string, id = "b-p") =>
  schema.node("paragraph", { id }, text(value))

const fixture = () =>
  schema.node("doc", null, [
    schema.node("title", null, text("Parity")),
    schema.node("paragraph", { id: "b-inline" }, [
      schema.text("plain "),
      schema.text("bold", [marks.strong.create()]),
      schema.text("italic", [marks.em.create()]),
      schema.text("struck", [marks.strike.create()]),
      schema.text("code", [marks.code.create()]),
      schema.text("link", [marks.link.create({ href: "https://x.test" })]),
      schema.node("hard_break"),
      schema.node("activity", { activityId: "act-1" }),
      schema.node("mention", { targetKind: "document", targetId: "doc-1" }),
    ]),
    schema.node("heading", { id: "b-h", level: 3 }, text("Heading")),
    schema.node("blockquote", { id: "b-q" }, [p("Quote")]),
    schema.node(
      "code_block",
      { id: "b-c", language: "ts" },
      text("const a = 1")
    ),
    schema.node("mermaid", { id: "b-m" }, text("graph TD; A-->B")),
    schema.node("horizontal_rule", { id: "b-hr" }),
    schema.node("drawing", { id: "b-d", drawingId: "d-1", snapshot: "{}" }),
    schema.node("image", {
      id: "b-img",
      fileId: "f-1",
      caption: "Sunset",
      displayWidth: 480,
    }),
    schema.node("file", { id: "b-file", fileId: "f-2", caption: "Spec" }),
    schema.node("bullet_list", { id: "b-ul" }, [
      schema.node("list_item", { id: "b-li" }, [p("Bullet", "b-li-p")]),
    ]),
    schema.node("ordered_list", { id: "b-ol", order: 4 }, [
      schema.node("list_item", { id: "b-oli" }, [p("Fourth", "b-oli-p")]),
    ]),
    schema.node("task_list", { id: "b-tl" }, [
      schema.node("task_item", { id: "b-ti", checked: true }, [
        p("Done", "b-ti-p"),
      ]),
    ]),
    schema.node("collapsible", { id: "b-col", open: false }, [
      p("Hidden", "b-col-p"),
    ]),
  ])

describe("web schema parity with @knight-os/editor-core", () => {
  it("names the same nodes and marks in the same order", () => {
    expect(Object.keys(schema.nodes)).toEqual(Object.keys(coreSchema.nodes))
    expect(Object.keys(schema.marks)).toEqual(Object.keys(coreSchema.marks))
  })

  it("reads a web document back through the core schema unchanged", () => {
    const doc = fixture()
    doc.check()
    const used = new Set<string>(["doc"])
    const usedMarks = new Set<string>()
    doc.descendants((node) => {
      used.add(node.type.name)
      node.marks.forEach((mark) => usedMarks.add(mark.type.name))
    })
    expect([...used].sort()).toEqual(Object.keys(schema.nodes).sort())
    expect([...usedMarks].sort()).toEqual(Object.keys(schema.marks).sort())

    const source = new Y.Doc()
    prosemirrorToYXmlFragment(doc, source.getXmlFragment(DOCUMENT_FRAGMENT))
    const server = new Y.Doc()
    Y.applyUpdateV2(server, Y.encodeStateAsUpdateV2(source))
    const read = yXmlFragmentToProseMirrorRootNode(
      server.getXmlFragment(DOCUMENT_FRAGMENT),
      coreSchema
    )
    read.check()
    expect(read.toJSON()).toEqual(doc.toJSON())
  })
})

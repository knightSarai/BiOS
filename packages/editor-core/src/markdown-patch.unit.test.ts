import type { Mark, Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import {
  prosemirrorToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror"
import * as Y from "yjs"
import { DOCUMENT_FRAGMENT, titledContentUpdate } from "./document-content"
import {
  parseMarkdownToBlocks,
  serializeBodyToMarkdown,
  serializeYDocToMarkdown,
} from "./markdown"
import {
  ContentPatchError,
  patchYDocBody,
  replaceYDocBody,
  RichContentDeletionError,
  UnsupportedSchemaVersionError,
  type ContentPatchOp,
} from "./patch"
import { coreMarks, coreNodeSpecs, coreMarkSpecs, coreSchema, SCHEMA_VERSION } from "./schema"
import { META_MAP, stampSchemaVersion, versionKey } from "./version-gate"

const s = coreSchema
const t = (value: string, ...marks: Mark[]) => s.text(value, marks)
const strong = coreMarks.strong.create()
const em = coreMarks.em.create()
const strike = coreMarks.strike.create()
const code = coreMarks.code.create()
const link = (href: string) => coreMarks.link.create({ href })

const p = (id: string | null, ...content: Node[]) =>
  s.node("paragraph", { id }, content)
const item = (id: string, ...content: Node[]) =>
  s.node("list_item", { id }, content)

const counter = (prefix: string) => {
  let next = 0
  return () => `${prefix}${++next}`
}

const kitchenSinkBlocks = () => [
  p(
    "b-p",
    t("plain "),
    t("bold", strong),
    t(" "),
    t("italic", em),
    t(" "),
    t("struck", strike),
    t(" "),
    t("co`de", code),
    t(" "),
    t("link ", link("https://x.test/a_(b)")),
    t("bold link", link("https://x.test/a_(b)"), strong),
    s.node("hard_break"),
    t("after break "),
    s.node("activity", { activityId: "act-1" }),
    t(" and "),
    s.node("mention", { targetKind: "document", targetId: "doc-1" }),
    s.node("mention", { targetKind: "activity", targetId: "act-2" })
  ),
  s.node("heading", { id: "b-h", level: 2 }, [t("Heading "), t("x", em)]),
  s.node("heading", { id: "b-h6", level: 6 }, [t("Deep #")]),
  s.node("blockquote", { id: "b-q" }, [
    p("b-q1", t("Quoted")),
    p("b-q2", t("Second "), t("line", strong)),
  ]),
  s.node("code_block", { id: "b-c", language: "ts" }, [
    t("const a = `x`\n```\n\n  indented"),
  ]),
  s.node("mermaid", { id: "b-m" }, [t("graph TD; A-->B")]),
  s.node("horizontal_rule", { id: "b-hr" }),
  s.node("drawing", {
    id: "b-d",
    drawingId: "draw-1",
    snapshot: '{"shapes":[1]}',
  }),
  s.node("image", { id: "b-img", fileId: "file-1", caption: 'Line one\nsays "hi" & <bye>', displayWidth: 320 }),
  s.node("image", { id: "b-img2", fileId: "file-2", caption: "", displayWidth: null }),
  s.node("file", { id: "b-file", fileId: "file-3", caption: "Report.pdf" }),
  s.node("bullet_list", { id: "b-ul" }, [
    item("b-li1", p("b-li1p", t("Bullet"))),
    item(
      "b-li2",
      p("b-li2p", t("Parent")),
      s.node("ordered_list", { id: "b-nol", order: 1 }, [
        item("b-nli", p("b-nlip", t("Nested one"))),
      ]),
      s.node("code_block", { id: "b-nc", language: "" }, [t("nested code")])
    ),
  ]),
  s.node("bullet_list", { id: "b-ul2" }, [
    item("b-li3", p("b-li3p", t("Separate list"))),
  ]),
  s.node("ordered_list", { id: "b-ol", order: 3 }, [
    item("b-oli1", p("b-oli1p", t("Third"))),
    item("b-oli2", p("b-oli2p", t("Fourth"))),
  ]),
  s.node("task_list", { id: "b-tl" }, [
    s.node("task_item", { id: "b-ti1", checked: true }, [p("b-ti1p", t("Done"))]),
    s.node("task_item", { id: "b-ti2", checked: false }, [
      p("b-ti2p", t("Todo")),
      s.node("task_list", { id: "b-ntl" }, [
        s.node("task_item", { id: "b-nti", checked: false }, [p("b-ntip")]),
      ]),
    ]),
  ]),
  s.node("collapsible", { id: "b-col", open: false }, [
    p("b-cols", t("Hidden "), t("summary", strong)),
    p("b-colb", t("Body")),
    s.node("collapsible", { id: "b-col2", open: true }, [p("b-col2s", t("Inner"))]),
  ]),
  s.node("collapsible", { id: "b-col3", open: true }, [p("b-col3s", t("Open"))]),
  p("b-empty"),
]

const docOf = (blocks: readonly Node[], title = "Kitchen sink") =>
  s.node("doc", null, [s.node("title", null, title ? [t(title)] : []), ...blocks])

const stripIds = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripIds)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "id")
      .map(([key, entry]) => [key, stripIds(entry)])
  )
}

const topLevelShape = (blocks: readonly Node[]) =>
  blocks.map((block) => ({
    id: block.attrs.id as unknown,
    content: stripIds(block.toJSON()),
  }))

const drawingsOf = (blocks: readonly Node[]) => {
  const map = new Map<string, string | null>()
  for (const block of blocks) {
    if (block.type.name === "drawing") {
      map.set(block.attrs.drawingId as string, block.attrs.snapshot as string)
    }
  }
  return map
}

const ydocOf = (blocks: readonly Node[], title = "Doc") => {
  const ydoc = new Y.Doc()
  prosemirrorToYXmlFragment(docOf(blocks, title), ydoc.getXmlFragment(DOCUMENT_FRAGMENT))
  ydoc.getMap<string>("drawings").set("draw-1", "shapes-live")
  stampSchemaVersion(ydoc)
  return ydoc
}

const readBlocks = (ydoc: Y.Doc) => {
  const doc = yXmlFragmentToProseMirrorRootNode(
    ydoc.getXmlFragment(DOCUMENT_FRAGMENT),
    s
  )
  doc.check()
  const blocks: Node[] = []
  doc.forEach((child, _offset, index) => {
    if (index > 0) blocks.push(child)
  })
  return { title: doc.firstChild?.textContent ?? "", blocks }
}

const textsOf = (ydoc: Y.Doc) =>
  readBlocks(ydoc).blocks.map((block) => block.textContent)

const roundTripBlocks = (blocks: readonly Node[]) =>
  parseMarkdownToBlocks(
    serializeBodyToMarkdown(docOf(blocks), { includeBlockIds: true }),
    { existingDrawings: drawingsOf(blocks), generateBlockId: counter("gen-") }
  )

const expectInlineRoundTrip = (...content: Node[]) => {
  const blocks = [p("x", ...content)]
  const back = roundTripBlocks(blocks)
  expect(back.map((block) => block.toJSON())).toEqual(
    blocks.map((block) => block.toJSON())
  )
}

describe("markdown serialization", () => {
  it("round-trips every node, mark, attribute and top-level block id", () => {
    const blocks = kitchenSinkBlocks()
    docOf(blocks).check()
    const nodes = new Set<string>(["doc"])
    const marks = new Set<string>()
    docOf(blocks).descendants((node) => {
      nodes.add(node.type.name)
      node.marks.forEach((mark) => marks.add(mark.type.name))
    })
    expect([...nodes].sort()).toEqual(Object.keys(coreNodeSpecs).sort())
    expect([...marks].sort()).toEqual(Object.keys(coreMarkSpecs).sort())

    const back = roundTripBlocks(blocks)
    docOf(back).check()
    expect(topLevelShape(back)).toEqual(topLevelShape(blocks))
    const drawing = back.find((block) => block.type.name === "drawing")
    expect(drawing?.attrs.snapshot).toBe('{"shapes":[1]}')
  })

  it("writes readable bios-flavoured markdown", () => {
    const markdown = serializeBodyToMarkdown(docOf(kitchenSinkBlocks()), {
      includeBlockIds: true,
      resolveActivity: (id) => (id === "act-1" ? "Run <5k>" : undefined),
      resolveMention: (kind, id) => (kind === "document" ? `Doc ${id}` : undefined),
    })
    expect(markdown).toContain("<!-- b:b-p -->\nplain **bold** *italic* ~~struck~~ ``co`de``")
    expect(markdown).toContain("[link **bold link**](<https://x.test/a_(b)>)")
    expect(markdown).toContain('<bios-activity id="act-1">Run &lt;5k&gt;</bios-activity>')
    expect(markdown).toContain('<bios-mention kind="document" id="doc-1">Doc doc-1</bios-mention>')
    expect(markdown).toContain('<bios-mention kind="activity" id="act-2" />')
    expect(markdown).toContain("\\\nafter break")
    expect(markdown).toContain("## Heading *x*")
    expect(markdown).toContain("###### Deep \\#")
    expect(markdown).toContain("> Quoted\n>\n> Second **line**")
    expect(markdown).toContain("````ts\nconst a = `x`\n```\n\n  indented\n````")
    expect(markdown).toContain("```mermaid\ngraph TD; A-->B\n```")
    expect(markdown).toContain('<!-- b:b-d -->\n<bios-drawing id="draw-1" />')
    expect(markdown).not.toContain("shapes")
    expect(markdown).toContain("- Bullet\n\n- Parent\n\n  1. Nested one\n\n  ```\n  nested code\n  ```")
    expect(markdown).toContain("3. Third\n4. Fourth")
    expect(markdown).toContain("- [x] Done\n\n- [ ] Todo\n\n  - [ ]")
    expect(markdown).toContain(
      "<details>\n<summary>Hidden **summary**</summary>\n\nBody\n\n<details open>\n<summary>Inner</summary>\n</details>\n</details>"
    )
    expect(markdown.endsWith("<!-- b:b-empty -->\n<p></p>")).toBe(true)
    expect(serializeBodyToMarkdown(docOf(kitchenSinkBlocks()))).not.toContain("<!--")
  })

  it("keeps adjacent lists of the same kind apart without ids", () => {
    const blocks = [
      s.node("bullet_list", { id: "a" }, [item("a1", p("a1p", t("one")))]),
      s.node("bullet_list", { id: "b" }, [item("b1", p("b1p", t("two")))]),
      s.node("bullet_list", { id: "c" }, [item("c1", p("c1p", t("three")))]),
      s.node("ordered_list", { id: "d", order: 1 }, [item("d1", p("d1p", t("x")))]),
      s.node("ordered_list", { id: "e", order: 1 }, [item("e1", p("e1p", t("y")))]),
    ]
    const markdown = serializeBodyToMarkdown(docOf(blocks))
    expect(markdown).toBe("- one\n\n* two\n\n- three\n\n1. x\n\n1) y")
    const back = parseMarkdownToBlocks(markdown)
    expect(back.map((block) => stripIds(block.toJSON()))).toEqual(
      blocks.map((block) => stripIds(block.toJSON()))
    )
  })

  it("escapes text that would otherwise read as markdown", () => {
    expectInlineRoundTrip(t("# not a heading * [x](y) <b>tag</b> `tick` ~~no~~ _u_ \\ &amp;"))
    expectInlineRoundTrip(t("- not a list"))
    expectInlineRoundTrip(t("1. not ordered"))
    expectInlineRoundTrip(t("---"))
    expectInlineRoundTrip(t("  leading and trailing  "))
    expectInlineRoundTrip(t("tab\there and\nnewline and nbsp"))
    expectInlineRoundTrip(t("<!-- b:fake -->"))
    expectInlineRoundTrip(t("<details>"))
    expectInlineRoundTrip(t("ends with breaks"), s.node("hard_break"), s.node("hard_break"))
    expectInlineRoundTrip(t("a"), s.node("hard_break"), t("- b"), s.node("hard_break"), t("  c"))
  })

  it("stays lossless where emphasis delimiters cannot express the marks", () => {
    expectInlineRoundTrip(t("x"), t(" bold with space ", strong), t("y"))
    expectInlineRoundTrip(t("foo.", strong), t("bar"))
    expectInlineRoundTrip(t("a", strong), t("b", strong, em), t("c", em))
    expectInlineRoundTrip(t("snake_case", em), t("_tail"))
    expectInlineRoundTrip(t(" ", code), t("``", code), t(" a ", code))
    expectInlineRoundTrip(t("one", link("https://a.test")), t("two", link("https://b.test")))
  })

  it("reads a doc and reports newer schemas", () => {
    const ydoc = ydocOf(kitchenSinkBlocks(), "Title here")
    const result = serializeYDocToMarkdown(ydoc, { includeBlockIds: true })
    expect(result.title).toBe("Title here")
    expect(result.unsupportedSchema).toBe(false)
    expect(result.markdown).toBe(
      serializeBodyToMarkdown(docOf(kitchenSinkBlocks()), { includeBlockIds: true })
    )
    expect(serializeYDocToMarkdown(new Y.Doc())).toEqual({
      title: "",
      markdown: "",
      unsupportedSchema: false,
    })
    const seeded = new Y.Doc()
    Y.applyUpdateV2(seeded, titledContentUpdate("Fresh"))
    expect(serializeYDocToMarkdown(seeded).markdown).toBe("")
    ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    expect(serializeYDocToMarkdown(ydoc).unsupportedSchema).toBe(true)
  })
})

describe("markdown parsing", () => {
  it("parses common agent markdown into valid blocks", () => {
    const blocks = parseMarkdownToBlocks(
      [
        "# Title-ish heading #",
        "Some *em* and __strong__ and ~strike~ and `code` text",
        "continued on a soft line.",
        "",
        "* [ ] open task",
        "* [X] closed task",
        "",
        "5) five",
        "6) six",
        "",
        "~~~python",
        "print(1)",
        "~~~",
        "",
        "***",
        "",
        "<details open><summary>Inline summary</summary>",
        "inside",
        "</details>",
        "",
        "Hello <bios-mention kind=\"activity\" id=\"a-9\">ignored label</bios-mention>!",
        "<https://auto.test>",
      ].join("\n"),
      { generateBlockId: counter("g") }
    )
    docOf(blocks).check()
    expect(blocks.map((block) => block.type.name)).toEqual([
      "heading",
      "paragraph",
      "task_list",
      "ordered_list",
      "code_block",
      "horizontal_rule",
      "collapsible",
      "paragraph",
    ])
    expect(blocks[0]?.textContent).toBe("Title-ish heading")
    expect(blocks[1]?.toJSON()).toEqual(
      p(
        "g2",
        t("Some "),
        t("em", em),
        t(" and "),
        t("strong", strong),
        t(" and "),
        t("strike", strike),
        t(" and "),
        t("code", code),
        t(" text continued on a soft line.")
      ).toJSON()
    )
    expect(blocks[2]?.child(1).attrs.checked).toBe(true)
    expect(blocks[3]?.attrs.order).toBe(5)
    expect(blocks[4]?.attrs.language).toBe("python")
    expect(blocks[6]?.attrs.open).toBe(true)
    expect(blocks[6]?.child(0).textContent).toBe("Inline summary")
    expect(blocks[7]?.child(1).toJSON()).toEqual({
      type: "mention",
      attrs: { targetKind: "activity", targetId: "a-9" },
    })
    expect(blocks[7]?.lastChild?.marks[0]?.attrs.href).toBe("https://auto.test")
  })

  it("strips unsafe links but keeps their text", () => {
    const [block] = parseMarkdownToBlocks(
      "[click](javascript:alert(1)) and [ok](https://ok.test) and <javascript:alert(2)> [x]( JaVaScript:alert(3)) [y](\u0001javascript:alert(4))"
    )
    expect(block?.textContent).toBe("click and ok and javascript:alert(2) x y")
    const hrefs: unknown[] = []
    block?.descendants((node) => {
      node.marks.forEach((mark) => hrefs.push(mark.attrs.href))
    })
    expect(hrefs).toEqual(["https://ok.test"])
  })

  it("flattens unsupported content inside a blockquote and returns at least one block", () => {
    const blocks = parseMarkdownToBlocks("> # Heading\n> - item\n>\n> ```\n> a\n> b\n> ```")
    docOf(blocks).check()
    expect(blocks[0]?.childCount).toBe(3)
    expect(parseMarkdownToBlocks("").map((block) => block.type.name)).toEqual([
      "paragraph",
    ])
  })

  it("keeps only a whole-pixel image width from 1 to 4096", () => {
    const widthOf = (width: string) =>
      parseMarkdownToBlocks(`<bios-image id="file-1" width="${width}" />`)[0]?.attrs.displayWidth
    expect(widthOf("320")).toBe(320)
    expect(widthOf("4096")).toBe(4096)
    for (const bad of ["0", "-5", "12.5", "1e3", "4097", "99999999", " 320", "Infinity", "abc"]) {
      expect(widthOf(bad), bad).toBeNull()
    }
  })

  it("lifts images, files and drawings out of a quote instead of dropping them", () => {
    const blocks = parseMarkdownToBlocks(
      '> Before\n> <bios-image id="file-1" caption="Chart" />\n> <bios-file id="file-2" />\n> After\n>\n> - <bios-drawing id="d1" />'
    )
    docOf(blocks).check()
    expect(blocks.map((block) => block.type.name)).toEqual([
      "blockquote",
      "image",
      "file",
      "blockquote",
      "drawing",
    ])
    expect(blocks[0]?.textContent).toBe("Before")
    expect(blocks[1]?.attrs).toMatchObject({ fileId: "file-1", caption: "Chart" })
    expect(blocks[3]?.textContent).toBe("After")
    const markdown = serializeBodyToMarkdown(docOf(blocks))
    expect(parseMarkdownToBlocks(markdown).map((block) => block.type.name)).toEqual(
      blocks.map((block) => block.type.name)
    )
  })

  it("assigns ids to every block, nested ones included", () => {
    const [list] = parseMarkdownToBlocks("<!-- b:keep -->\n- a\n  - b", {
      generateBlockId: counter("n"),
    })
    const ids: unknown[] = [list?.attrs.id]
    list?.descendants((node) => {
      if ("id" in node.attrs) ids.push(node.attrs.id)
    })
    expect(ids[0]).toBe("keep")
    expect(ids.every((id) => typeof id === "string")).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

const baseBlocks = () => [
  p("p1", t("Alpha paragraph")),
  p("p2", t("Beta paragraph")),
  s.node("drawing", { id: "d1", drawingId: "draw-1", snapshot: "snap" }),
  p("p3", t("Gamma with "), s.node("activity", { activityId: "act-1" })),
  p("p4", t("Delta repeated")),
  p("p5", t("Epsilon repeated")),
]

const patched = (patches: readonly ContentPatchOp[], blocks = baseBlocks()) => {
  const ydoc = ydocOf(blocks)
  const delta = patchYDocBody(ydoc, patches, { generateBlockId: counter("new-") })
  return { ydoc, delta }
}

const snapshotOf = (ydoc: Y.Doc) => Y.encodeStateAsUpdateV2(ydoc)

describe("patchYDocBody", () => {
  it("replaces text inside one block and keeps its id", () => {
    const { ydoc } = patched([{ op: "replace", oldText: "Beta", newText: "**Bold beta**" }])
    const { blocks } = readBlocks(ydoc)
    expect(blocks[1]?.attrs.id).toBe("p2")
    expect(blocks[1]?.toJSON()).toEqual(
      p("p2", t("Bold beta", strong), t(" paragraph")).toJSON()
    )
    expect(blocks[2]?.attrs.snapshot).toBe("snap")
  })

  it("replaces every match with replaceAll and rejects ambiguity without it", () => {
    const { ydoc } = patched([
      { op: "replace", oldText: "repeated", newText: "again", replaceAll: true },
    ])
    expect(textsOf(ydoc).slice(4)).toEqual(["Delta again", "Epsilon again"])
    expect(() => patched([{ op: "replace", oldText: "repeated", newText: "x" }])).toThrow(
      ContentPatchError
    )
    expect(() => patched([{ op: "replace", oldText: "missing", newText: "x" }])).toThrow(
      /not found/
    )
  })

  it("inserts around a unique anchor", () => {
    const { ydoc } = patched([
      { op: "insert_before", anchor: "Alpha", text: "Pre " },
      { op: "insert_after", anchor: "Gamma with", text: " extra" },
      { op: "insert_after", anchor: "Beta paragraph", text: "\n\nNew paragraph" },
    ])
    const { blocks } = readBlocks(ydoc)
    expect(blocks.map((block) => block.textContent)).toEqual([
      "Pre Alpha paragraph",
      "Beta paragraph",
      "New paragraph",
      "",
      "Gamma with extra ",
      "Delta repeated",
      "Epsilon repeated",
    ])
    expect(blocks.map((block) => block.attrs.id)).toEqual([
      "p1",
      "p2",
      "new-1",
      "d1",
      "p3",
      "p4",
      "p5",
    ])
    expect(() => patched([{ op: "insert_before", anchor: "repeated", text: "x" }])).toThrow(
      /2 times/
    )
    expect(() => patched([{ op: "insert_after", anchor: "nope", text: "x" }])).toThrow(
      /not found/
    )
  })

  it("prepends and appends whole blocks", () => {
    const { ydoc } = patched([
      { op: "prepend", text: "## Top" },
      { op: "append", text: "- [ ] last" },
    ])
    const { blocks } = readBlocks(ydoc)
    expect(blocks[0]?.type.name).toBe("heading")
    expect(blocks[blocks.length - 1]?.type.name).toBe("task_list")
    expect(blocks).toHaveLength(8)
  })

  it("edits blocks by id", () => {
    const { ydoc } = patched([
      { op: "replace_block", blockId: "p1", markdown: "Alpha *rewritten*" },
      { op: "insert_after_block", blockId: "p1", markdown: "After one\n\nAfter two" },
      { op: "insert_before_block", blockId: "p5", markdown: "<!-- b:p1 -->\n# Before five" },
      { op: "delete_block", blockId: "p4" },
    ])
    const { blocks } = readBlocks(ydoc)
    expect(blocks.map((block) => block.textContent)).toEqual([
      "Alpha rewritten",
      "After one",
      "After two",
      "Beta paragraph",
      "",
      "Gamma with ",
      "Before five",
      "Epsilon repeated",
    ])
    const ids = blocks.map((block) => block.attrs.id as string)
    expect(ids[0]).toBe("p1")
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids[6]).not.toBe("p1")
  })

  it("fails on an unknown block id and on too many ops", () => {
    expect(() => patched([{ op: "delete_block", blockId: "ghost" }])).toThrow(
      /ghost was not found/
    )
    const many = Array.from({ length: 51 }, (): ContentPatchOp => ({
      op: "append",
      text: "x",
    }))
    let caught: unknown
    try {
      patched(many)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ContentPatchError)
    expect((caught as ContentPatchError).code).toBe("CONTENT_PATCH_FAILED")
    expect(() => patched(many.slice(0, 50))).not.toThrow()
    const ydoc = ydocOf(baseBlocks())
    expect(() =>
      patchYDocBody(ydoc, many.slice(0, 3), { maxOps: 2 })
    ).toThrow(/limit is 2/)
  })

  it("leaves the doc untouched when a later op fails", () => {
    const ydoc = ydocOf(baseBlocks())
    const before = snapshotOf(ydoc)
    let caught: unknown
    try {
      patchYDocBody(ydoc, [
        { op: "replace", oldText: "Alpha", newText: "Changed" },
        { op: "replace", oldText: "does not exist", newText: "x" },
      ])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ContentPatchError)
    expect((caught as ContentPatchError).opIndex).toBe(1)
    expect(snapshotOf(ydoc)).toEqual(before)
  })

  it("returns an empty delta when nothing changes", () => {
    const ydoc = ydocOf(baseBlocks())
    expect(patchYDocBody(ydoc, [])).toEqual(new Uint8Array())
    expect(
      patchYDocBody(ydoc, [{ op: "replace", oldText: "Alpha", newText: "Alpha" }])
    ).toEqual(new Uint8Array())
  })

  it("keeps image and file blocks through text edits and blocks deleting them unless allowed", () => {
    const blocks = () => [
      p("p1", t("Alpha")),
      s.node("image", { id: "i1", fileId: "file-1", caption: "Chart", displayWidth: 480 }),
      s.node("file", { id: "f1", fileId: "file-2", caption: "" }),
      p("p2", t("Beta")),
    ]
    const shape = (ydoc: Y.Doc) => readBlocks(ydoc).blocks.map((block) => block.toJSON())
    const edited = ydocOf(blocks())
    patchYDocBody(edited, [{ op: "replace", oldText: "Alpha", newText: "Alpha two" }])
    expect(shape(edited)).toEqual(
      shape(ydocOf([p("p1", t("Alpha two")), ...blocks().slice(1)]))
    )
    const replaced = ydocOf(blocks())
    expect(() => replaceYDocBody(replaced, "Alpha\n\nBeta")).toThrow(RichContentDeletionError)
    const deleted = ydocOf(blocks())
    let error: unknown = null
    try {
      patchYDocBody(deleted, [{ op: "delete_block", blockId: "i1" }, { op: "delete_block", blockId: "f1" }])
    } catch (caught) {
      error = caught
    }
    expect((error as RichContentDeletionError).blocks).toEqual([
      { kind: "image", id: "file-1", blockId: "i1" },
      { kind: "file", id: "file-2", blockId: "f1" },
    ])
    patchYDocBody(deleted, [{ op: "delete_block", blockId: "i1" }], { allowDeletingRichBlocks: true })
    expect(readBlocks(deleted).blocks.map((block) => block.type.name)).toEqual(["paragraph", "file", "paragraph"])
  })

  it("blocks deleting drawings and activities unless allowed", () => {
    const tryPatch = (patches: ContentPatchOp[], allow = false) => {
      const ydoc = ydocOf(baseBlocks())
      const before = snapshotOf(ydoc)
      try {
        patchYDocBody(ydoc, patches, { allowDeletingRichBlocks: allow })
        return { ydoc, error: null }
      } catch (error) {
        expect(snapshotOf(ydoc)).toEqual(before)
        return { ydoc, error }
      }
    }
    const drawing = tryPatch([{ op: "delete_block", blockId: "d1" }])
    expect(drawing.error).toBeInstanceOf(RichContentDeletionError)
    expect((drawing.error as RichContentDeletionError).code).toBe(
      "RICH_CONTENT_DELETION_BLOCKED"
    )
    expect((drawing.error as RichContentDeletionError).blocks).toEqual([
      { kind: "drawing", id: "draw-1", blockId: "d1" },
    ])
    const activity = tryPatch([
      { op: "replace_block", blockId: "p3", markdown: "Gamma without it" },
    ])
    expect((activity.error as RichContentDeletionError).blocks).toEqual([
      { kind: "activity", id: "act-1", blockId: "p3" },
    ])
    const moved = tryPatch([
      { op: "delete_block", blockId: "d1" },
      { op: "append", text: '<bios-drawing id="draw-1" />' },
    ])
    expect(moved.error).toBeNull()
    const movedBlocks = readBlocks(moved.ydoc).blocks
    expect(movedBlocks[movedBlocks.length - 1]?.attrs.snapshot).toBe("snap")

    const allowed = tryPatch([{ op: "delete_block", blockId: "d1" }], true)
    expect(allowed.error).toBeNull()
    expect(readBlocks(allowed.ydoc).blocks.some((block) => block.type.name === "drawing")).toBe(
      false
    )
    expect(allowed.ydoc.getMap("drawings").get("draw-1")).toBe("shapes-live")
  })

  it("refuses a doc stamped with a newer schema without touching it", () => {
    const ydoc = ydocOf(baseBlocks())
    ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    const before = snapshotOf(ydoc)
    expect(() => patchYDocBody(ydoc, [{ op: "append", text: "x" }])).toThrow(
      UnsupportedSchemaVersionError
    )
    expect(() => replaceYDocBody(ydoc, "x")).toThrow(UnsupportedSchemaVersionError)
    expect(snapshotOf(ydoc)).toEqual(before)
  })

  it("merges a concurrent client edit with an agent patch on another block", () => {
    const server = ydocOf(baseBlocks())
    const client = new Y.Doc()
    Y.applyUpdateV2(client, snapshotOf(server))

    const firstParagraph = client.getXmlFragment(DOCUMENT_FRAGMENT).get(1)
    if (!(firstParagraph instanceof Y.XmlElement)) throw new Error("no paragraph")
    const clientUpdates: Uint8Array[] = []
    client.on("updateV2", (update: Uint8Array) => clientUpdates.push(update))
    const textNode = firstParagraph.get(0)
    if (!(textNode instanceof Y.XmlText)) throw new Error("no text")
    textNode.insert(0, "Client: ")

    const agentDelta = patchYDocBody(server, [
      { op: "replace_block", blockId: "p2", markdown: "Agent rewrote beta" },
    ])
    expect(agentDelta.length).toBeGreaterThan(0)
    expect(agentDelta.length).toBeLessThan(snapshotOf(server).length)

    Y.applyUpdateV2(server, Y.mergeUpdatesV2(clientUpdates))
    Y.applyUpdateV2(client, agentDelta)

    for (const ydoc of [server, client]) {
      const { blocks } = readBlocks(ydoc)
      expect(blocks.map((block) => block.textContent)).toEqual([
        "Client: Alpha paragraph",
        "Agent rewrote beta",
        "",
        "Gamma with ",
        "Delta repeated",
        "Epsilon repeated",
      ])
      expect(blocks[1]?.attrs.id).toBe("p2")
      expect(blocks[2]?.attrs).toEqual({ id: "d1", drawingId: "draw-1", snapshot: "snap" })
      expect(ydoc.getMap("drawings").get("draw-1")).toBe("shapes-live")
    }
    expect(snapshotOf(server)).toEqual(snapshotOf(client))
  })

  it("only rewrites the blocks that changed", () => {
    const ydoc = ydocOf(baseBlocks())
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    const untouched = [0, 1, 3, 4, 5, 6].map((index) => fragment.get(index))
    patchYDocBody(ydoc, [{ op: "replace", oldText: "Beta", newText: "Beta 2" }])
    expect([0, 1, 3, 4, 5, 6].map((index) => fragment.get(index))).toEqual(untouched)
  })

  it("appends cleanly onto a fresh empty doc without leaving a leading blank paragraph", () => {
    const ydoc = new Y.Doc()
    patchYDocBody(ydoc, [{ op: "append", text: "First note" }])
    expect(textsOf(ydoc)).toEqual(["First note"])
  })

  it("matches text anchors using the same resolved activity and mention labels", () => {
    const ydoc = ydocOf(baseBlocks())
    const resolveActivity = (id: string) => (id === "act-1" ? "Bench Press" : undefined)
    const { markdown } = serializeYDocToMarkdown(ydoc, { resolveActivity })
    expect(markdown).toContain('<bios-activity id="act-1">Bench Press</bios-activity>')
    patchYDocBody(
      ydoc,
      [
        {
          op: "insert_after",
          anchor: '<bios-activity id="act-1">Bench Press</bios-activity>',
          text: " logged",
        },
      ],
      { resolveActivity }
    )
    expect(textsOf(ydoc)[3]).toBe("Gamma with  logged")
  })
})

describe("replaceYDocBody", () => {
  it("keeps every block, nested ids included, when the markdown reads back the same", () => {
    const blocks = kitchenSinkBlocks()
    const ydoc = ydocOf(blocks)
    const withIds = serializeBodyToMarkdown(docOf(blocks), { includeBlockIds: true })
    expect(replaceYDocBody(ydoc, withIds)).toEqual(new Uint8Array())
    const withoutIds = serializeBodyToMarkdown(docOf(blocks))
    expect(replaceYDocBody(ydoc, withoutIds)).toEqual(new Uint8Array())
    expect(readBlocks(ydoc).blocks.map((block) => block.toJSON())).toEqual(
      blocks.map((block) => block.toJSON())
    )
  })

  it("rewrites a changed block in place and keeps the title", () => {
    const ydoc = ydocOf(baseBlocks(), "My title")
    const markdown = serializeBodyToMarkdown(docOf(baseBlocks())).replace(
      "Delta repeated",
      "Delta *changed*"
    )
    const delta = replaceYDocBody(ydoc, markdown)
    expect(delta.length).toBeGreaterThan(0)
    const { title, blocks } = readBlocks(ydoc)
    expect(title).toBe("My title")
    expect(blocks[4]?.attrs.id).toBe("p4")
    expect(blocks[4]?.textContent).toBe("Delta changed")
  })

  it("seeds an empty doc and leaves one empty paragraph for empty markdown", () => {
    const fresh = new Y.Doc()
    const delta = replaceYDocBody(fresh, "Hello **world**", {
      generateBlockId: counter("s"),
    })
    const replica = new Y.Doc()
    Y.applyUpdateV2(replica, delta)
    expect(readBlocks(replica).blocks.map((block) => block.toJSON())).toEqual([
      p("s1", t("Hello "), t("world", strong)).toJSON(),
    ])

    const ydoc = ydocOf([p("only", t("text"))])
    replaceYDocBody(ydoc, "   ")
    const { blocks } = readBlocks(ydoc)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.type.name).toBe("paragraph")
    expect(blocks[0]?.childCount).toBe(0)
  })

  it("blocks dropping a drawing unless allowed", () => {
    const ydoc = ydocOf(baseBlocks())
    expect(() => replaceYDocBody(ydoc, "Only text")).toThrow(RichContentDeletionError)
    expect(textsOf(ydoc)[0]).toBe("Alpha paragraph")
    replaceYDocBody(ydoc, "Only text", { allowDeletingRichBlocks: true })
    expect(textsOf(ydoc)).toEqual(["Only text"])
  })
})

const expectBlocksRoundTrip = (blocks: readonly Node[]) => {
  docOf(blocks).check()
  expect(topLevelShape(roundTripBlocks(blocks))).toEqual(topLevelShape(blocks))
}

describe("lossless markdown", () => {
  it("keeps a hard break inside a list item", () => {
    expectBlocksRoundTrip([
      s.node("bullet_list", { id: "ul" }, [
        item("li1", p("li1p", t("first line"), s.node("hard_break"), t("second line"))),
        item("li2", p("li2p", t("next"))),
      ]),
      s.node("ordered_list", { id: "ol", order: 1 }, [
        item("oli", p("olip", t("a"), s.node("hard_break"), s.node("hard_break"), t("b"))),
      ]),
    ])
  })

  it("keeps a hard break that carries marks", () => {
    expectInlineRoundTrip(
      t("bold", strong),
      s.node("hard_break", null, undefined, [strong]),
      t("still bold", strong)
    )
    expectInlineRoundTrip(t("a", em), s.node("hard_break", null, undefined, [em]), t("b"))
  })

  it("keeps tabs in fenced code, top level and nested", () => {
    const makefile = "all:\n\tgo build ./...\n\t\techo done\n\n\t"
    expectBlocksRoundTrip([
      s.node("code_block", { id: "mk", language: "make" }, [t(makefile)]),
      s.node("bullet_list", { id: "ul" }, [
        item(
          "li",
          p("lip", t("Makefile")),
          s.node("code_block", { id: "nc", language: "" }, [t("x:\n\ty\n  \n\tz")])
        ),
      ]),
    ])
  })

  it("keeps entity-like text in link destinations", () => {
    expectInlineRoundTrip(
      t("query", link("https://x.test/?a=1&amp;b=2&lt;3")),
      t(" and "),
      t("plain", link("https://x.test/?a=1&b=2"))
    )
  })

  it("keeps a code block whose language is mermaid apart from a mermaid block", () => {
    expectBlocksRoundTrip([
      s.node("code_block", { id: "c1", language: "mermaid" }, [t("graph TD; A-->B")]),
      s.node("mermaid", { id: "m1" }, [t("graph TD; A-->B")]),
      s.node("code_block", { id: "c2", language: "a`b\\c&amp;" }, [t("x")]),
    ])
  })

  it("keeps carriage returns, newlines in code marks and long ordered list numbers", () => {
    expectInlineRoundTrip(t("a\rb "), t("x\ny", code), t(" c\r\n", em))
    expectBlocksRoundTrip([
      s.node("ordered_list", { id: "ol", order: 123456789012 }, [
        item("oli", p("olip", t("big"))),
      ]),
    ])
  })

  it("leaves a list item with a hard break alone when appending", () => {
    const blocks = [
      s.node("bullet_list", { id: "ul" }, [
        item("li1", p("li1p", t("one"), s.node("hard_break"), t("two"))),
      ]),
    ]
    const ydoc = ydocOf(blocks)
    const listBefore = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)
    patchYDocBody(ydoc, [{ op: "append", text: "tail" }], { generateBlockId: counter("a") })
    const after = readBlocks(ydoc).blocks
    expect(after.map((block) => block.toJSON())).toEqual([
      blocks[0]?.toJSON(),
      p("a1", t("tail")).toJSON(),
    ])
    expect(ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)).toBe(listBefore)
  })
})

const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const fuzzBlocks = (random: () => number) => {
  const pick = <T,>(values: readonly T[]): T => {
    const value = values[Math.floor(random() * values.length)]
    if (value === undefined) throw new Error("empty pick")
    return value
  }
  const chance = (p: number) => random() < p
  const ids = counter("f")
  const chars = ["a", "b", "z", " ", "\t", "*", "_", "`", "&", "&amp;", "<", ">", "[", "]", "\\", "#", "-", "1.", "~", "|", "!", "("]
  const word = () => {
    let value = ""
    const length = 1 + Math.floor(random() * 6)
    for (let index = 0; index < length; index += 1) value += pick(chars)
    return value
  }
  const markSets: readonly Mark[][] = [[], [], [strong], [em], [strike], [strong, em], [link("https://x.test/?q=1&amp;r=(2)")]]
  const inline = () => {
    const content: Node[] = []
    const count = 1 + Math.floor(random() * 5)
    for (let index = 0; index < count; index += 1) {
      const marks = pick(markSets)
      if (chance(0.15)) content.push(s.node("hard_break", null, undefined, chance(0.5) ? marks : []))
      else if (chance(0.1)) content.push(t(word().replace(/\n/g, ""), code))
      else content.push(t(word(), ...marks))
    }
    return content
  }
  const paragraph = () => p(ids(), ...inline())
  const codeBlock = () =>
    s.node("code_block", { id: ids(), language: pick(["", "make", "mermaid", "ts"]) }, [
      t(`${word()}\n\t${word()}\n\n\t\t${word()}`),
    ])
  const list = (depth: number): Node => {
    const kind = pick(["bullet_list", "ordered_list"] as const)
    const items: Node[] = []
    const count = 1 + Math.floor(random() * 3)
    for (let index = 0; index < count; index += 1) {
      const content: Node[] = [paragraph()]
      if (chance(0.3)) content.push(codeBlock())
      if (depth < 2 && chance(0.3)) content.push(list(depth + 1))
      items.push(item(ids(), ...content))
    }
    return kind === "ordered_list"
      ? s.node(kind, { id: ids(), order: 1 + Math.floor(random() * 20) }, items)
      : s.node(kind, { id: ids() }, items)
  }
  const block = (): Node =>
    pick([
      paragraph,
      paragraph,
      codeBlock,
      () => list(0),
      () => s.node("heading", { id: ids(), level: 1 + Math.floor(random() * 6) }, inline().filter((node) => node.type.name !== "hard_break")),
      () => s.node("blockquote", { id: ids() }, [paragraph(), paragraph()]),
      () => s.node("drawing", { id: ids(), drawingId: `draw-${ids()}`, snapshot: "{}" }),
      () => s.node("mermaid", { id: ids() }, [t(`graph TD; ${word()}`)]),
      () => s.node("horizontal_rule", { id: ids() }),
    ])()
  const blocks: Node[] = []
  const count = 1 + Math.floor(random() * 6)
  for (let index = 0; index < count; index += 1) blocks.push(block())
  return blocks
}

describe("markdown fuzz round-trip", () => {
  it("round-trips seeded random documents", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const blocks = fuzzBlocks(mulberry32(seed))
      const markdown = serializeBodyToMarkdown(docOf(blocks), { includeBlockIds: true })
      const back = parseMarkdownToBlocks(markdown, {
        existingDrawings: drawingsOf(blocks),
        generateBlockId: counter("gen-"),
      })
      expect({ seed, blocks: topLevelShape(back) }).toEqual({ seed, blocks: topLevelShape(blocks) })
    }
  })
})

describe("same-paragraph collaboration", () => {
  it("merges a client edit and an agent patch inside one paragraph", () => {
    const server = ydocOf(baseBlocks())
    const client = new Y.Doc()
    Y.applyUpdateV2(client, snapshotOf(server))
    const clientUpdates: Uint8Array[] = []
    client.on("updateV2", (update: Uint8Array) => clientUpdates.push(update))
    const clientParagraph = client.getXmlFragment(DOCUMENT_FRAGMENT).get(1)
    if (!(clientParagraph instanceof Y.XmlElement)) throw new Error("no paragraph")
    const clientText = clientParagraph.get(0)
    if (!(clientText instanceof Y.XmlText)) throw new Error("no text")
    clientText.insert(0, "Client: ")

    const agentDelta = patchYDocBody(server, [
      { op: "replace", oldText: "Alpha paragraph", newText: "Alpha paragraph, edited" },
    ])
    Y.applyUpdateV2(server, Y.mergeUpdatesV2(clientUpdates))
    Y.applyUpdateV2(client, agentDelta)

    for (const ydoc of [server, client]) {
      const { blocks } = readBlocks(ydoc)
      expect(blocks[0]?.textContent).toBe("Client: Alpha paragraph, edited")
      expect(blocks[0]?.attrs.id).toBe("p1")
    }
    expect(snapshotOf(server)).toEqual(snapshotOf(client))
  })

  it("keeps the paragraph's Yjs items so relative positions survive", () => {
    const ydoc = ydocOf(baseBlocks())
    const paragraph = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)
    if (!(paragraph instanceof Y.XmlElement)) throw new Error("no paragraph")
    const text = paragraph.get(0)
    if (!(text instanceof Y.XmlText)) throw new Error("no text")
    const cursor = Y.createRelativePositionFromTypeIndex(text, "Alpha ".length)

    patchYDocBody(ydoc, [{ op: "replace", oldText: "Alpha", newText: "Omega" }])

    expect(ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)).toBe(paragraph)
    expect(paragraph.get(0)).toBe(text)
    expect(text.toString()).toBe("Omega paragraph")
    const resolved = Y.createAbsolutePositionFromRelativePosition(cursor, ydoc)
    expect(resolved?.type).toBe(text)
    expect(resolved?.index).toBe("Omega ".length)
  })

  it("updates block attributes in place", () => {
    const ydoc = ydocOf([s.node("heading", { id: "h", level: 2 }, [t("Title")])])
    const heading = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)
    patchYDocBody(ydoc, [{ op: "replace_block", blockId: "h", markdown: "### Title" }])
    expect(ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(1)).toBe(heading)
    expect(readBlocks(ydoc).blocks[0]?.attrs).toEqual({ id: "h", level: 3 })
  })

  it("emits a single update when seeding a fresh doc", () => {
    for (const write of [
      (ydoc: Y.Doc) => patchYDocBody(ydoc, [{ op: "append", text: "First" }]),
      (ydoc: Y.Doc) => replaceYDocBody(ydoc, "First\n\nSecond"),
    ]) {
      const ydoc = new Y.Doc()
      const updates: Uint8Array[] = []
      ydoc.on("updateV2", (update: Uint8Array) => updates.push(update))
      const delta = write(ydoc)
      expect(updates).toHaveLength(1)
      const replica = new Y.Doc()
      Y.applyUpdateV2(replica, delta)
      expect(textsOf(replica)).toEqual(textsOf(ydoc))
    }
  })

  it("falls back to a linear diff on very large documents", () => {
    const many = Array.from({ length: 700 }, (_, index) => p(`b${index}`, t(`line ${index}`)))
    const ydoc = ydocOf(many)
    const markdown = serializeBodyToMarkdown(docOf(many), { includeBlockIds: true })
      .replace("line 350", "line 350 changed")
    replaceYDocBody(ydoc, markdown)
    const texts = textsOf(ydoc)
    expect(texts).toHaveLength(700)
    expect(texts[350]).toBe("line 350 changed")
    expect(readBlocks(ydoc).blocks[350]?.attrs.id).toBe("b350")
  })
})

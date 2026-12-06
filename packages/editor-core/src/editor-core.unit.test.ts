import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import {
  prosemirrorToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror"
import * as Y from "yjs"
import {
  DOCUMENT_FRAGMENT,
  replaceTitleInDoc,
  SEED_CLIENT_ID,
  seedClientIdForTitle,
  seedDocument,
  seedDocumentNotes,
  seedDocumentWithTitle,
  titledContentUpdate,
  titleOf,
} from "./document-content"
import { isSafeHref, normalizeHref } from "./links"
import {
  contentOf,
  deriveContentFromYDoc,
  excerptOf,
  fileRefsOf,
  mentionsOf,
} from "./mention-index"
import {
  coreMarks,
  coreMarkSpecs,
  coreNodes,
  coreNodeSpecs,
  coreSchema,
  imageWidthOf,
  SCHEMA_VERSION,
} from "./schema"
import {
  docSchemaVersion,
  isNewerSchemaVersion,
  META_MAP,
  stampSchemaVersion,
  updateSchemaVersion,
  versionKey,
} from "./version-gate"

const s = coreSchema
const text = (value: string) =>
  value ? [s.text(value)] : []
const p = (...content: Node[]) =>
  s.node("paragraph", { id: "b-p" }, content)
const plain = (value: string) => p(...text(value))

const everyNodeAndMark = () =>
  s.node("doc", null, [
    s.node("title", null, text("Kitchen sink")),
    p(
      s.text("plain "),
      s.text("bold", [coreMarks.strong.create()]),
      s.text("italic", [coreMarks.em.create()]),
      s.text("struck", [coreMarks.strike.create()]),
      s.text("code", [coreMarks.code.create()]),
      s.text("link", [coreMarks.link.create({ href: "https://x.test" })]),
      s.node("hard_break"),
      s.node("activity", { activityId: "act-1" }),
      s.node("mention", { targetKind: "document", targetId: "doc-1" }),
      s.node("mention", { targetKind: "activity", targetId: "act-2" })
    ),
    s.node("heading", { id: "b-h", level: 2 }, text("Heading")),
    s.node("blockquote", { id: "b-q" }, [plain("Quoted")]),
    s.node(
      "code_block",
      { id: "b-c", language: "ts" },
      text("const a = 1")
    ),
    s.node("mermaid", { id: "b-m" }, text("graph TD; A-->B")),
    s.node("horizontal_rule", { id: "b-hr" }),
    s.node("drawing", { id: "b-d", drawingId: "draw-1", snapshot: "{}" }),
    s.node("image", {
      id: "b-img",
      fileId: "file-img",
      caption: "A photo",
      displayWidth: 320,
    }),
    s.node("file", { id: "b-file", fileId: "file-pdf", caption: "Spec" }),
    s.node("bullet_list", { id: "b-ul" }, [
      s.node("list_item", { id: "b-li" }, [plain("Bullet")]),
    ]),
    s.node("ordered_list", { id: "b-ol", order: 3 }, [
      s.node("list_item", { id: "b-li2" }, [plain("Third")]),
    ]),
    s.node("task_list", { id: "b-tl" }, [
      s.node("task_item", { id: "b-ti", checked: true }, [plain("Done")]),
    ]),
    s.node("collapsible", { id: "b-col", open: false }, [plain("Hidden")]),
  ])

const roundTrip = (doc: Node) => {
  const source = new Y.Doc()
  prosemirrorToYXmlFragment(doc, source.getXmlFragment(DOCUMENT_FRAGMENT))
  const fresh = new Y.Doc()
  Y.applyUpdateV2(fresh, Y.encodeStateAsUpdateV2(source))
  return yXmlFragmentToProseMirrorRootNode(
    fresh.getXmlFragment(DOCUMENT_FRAGMENT),
    s
  )
}

const docFromUpdates = (...updates: Uint8Array[]) => {
  const ydoc = new Y.Doc()
  for (const update of updates) Y.applyUpdateV2(ydoc, update)
  return ydoc
}

const readDoc = (ydoc: Y.Doc) =>
  yXmlFragmentToProseMirrorRootNode(
    ydoc.getXmlFragment(DOCUMENT_FRAGMENT),
    s
  )

describe("core schema", () => {
  it("builds every node and mark from the core specs", () => {
    expect(Object.keys(coreNodes)).toEqual(Object.keys(coreNodeSpecs))
    expect(Object.keys(coreMarks)).toEqual(Object.keys(coreMarkSpecs))
    expect(SCHEMA_VERSION).toBe(2)
  })

  it("round-trips every node and mark through Yjs unchanged", () => {
    const doc = everyNodeAndMark()
    doc.check()
    const used = new Set<string>()
    const marks = new Set<string>()
    doc.descendants((node) => {
      used.add(node.type.name)
      node.marks.forEach((mark) => marks.add(mark.type.name))
    })
    used.add("doc")
    expect([...used].sort()).toEqual(Object.keys(coreNodeSpecs).sort())
    expect([...marks].sort()).toEqual(Object.keys(coreMarkSpecs).sort())

    const back = roundTrip(doc)
    expect(back.toJSON()).toEqual(doc.toJSON())
  })

  it("accepts only whole image widths from 1 to 4096", () => {
    expect(["1", "640", "4096"].map(imageWidthOf)).toEqual([1, 640, 4096])
    expect(["0", "4097", "12345", "-5", "1.5", "1e3", " 640", "640px", "", null, undefined].map(imageWidthOf)).toEqual(
      Array(11).fill(null)
    )
  })
})

describe("links", () => {
  it("keeps only safe schemes", () => {
    expect(isSafeHref("https://a.test")).toBe(true)
    expect(isSafeHref("/relative")).toBe(true)
    expect(isSafeHref("javascript:alert(1)")).toBe(false)
    expect(isSafeHref(" javascript:alert(1)")).toBe(false)
    expect(isSafeHref("java\tscript:alert(1)")).toBe(false)
    expect(isSafeHref("\u0001JavaScript:alert(1)")).toBe(false)
    expect(normalizeHref(" example.com ")).toBe("https://example.com")
    expect(normalizeHref("#top")).toBe("#top")
    expect(normalizeHref("javascript:alert(1)")).toBe("")
    expect(normalizeHref("  ")).toBe("")
  })

  it("reads the scheme the way a browser does", () => {
    expect(isSafeHref(" javascript:alert(1)")).toBe(false)
    expect(isSafeHref("\u0000javascript:alert(1)")).toBe(false)
    expect(isSafeHref("\u001fjavascript:alert(1) ")).toBe(false)
    expect(isSafeHref("java\tscript:alert(1)")).toBe(false)
    expect(isSafeHref("java\nscript:alert(1)")).toBe(false)
    expect(isSafeHref("\r\njava\rscript:alert(1)")).toBe(false)
    expect(isSafeHref("JavaScript:alert(1)")).toBe(false)
    expect(isSafeHref(" https://a.test")).toBe(true)
    expect(isSafeHref("http://a.test")).toBe(true)
    expect(isSafeHref("mailto:a@b.test")).toBe(true)
    expect(isSafeHref("tel:+15551234")).toBe(true)
    expect(isSafeHref("#top")).toBe(true)
    expect(isSafeHref("notes/today")).toBe(true)
    expect(isSafeHref("my notes:today")).toBe(true)
  })
})

describe("seeding", () => {
  it("merges two independent empty seeds into one skeleton", () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    seedDocument(a)
    seedDocument(b)
    const merged = docFromUpdates(
      Y.encodeStateAsUpdateV2(a),
      Y.encodeStateAsUpdateV2(b)
    )
    const doc = readDoc(merged)
    expect(doc.childCount).toBe(2)
    expect(doc.child(0).type.name).toBe("title")
    expect(doc.child(1).type.name).toBe("paragraph")
  })

  it("never doubles a title seeded on two devices", () => {
    const a = titledContentUpdate("2026-12-05")
    const b = titledContentUpdate("2026-12-05")
    expect(b).toEqual(a)
    const doc = readDoc(docFromUpdates(a, b))
    expect(titleOf(doc)).toBe("2026-12-05")
    expect(doc.childCount).toBe(2)
  })

  it("writes the same title items from seedDocumentWithTitle and titledContentUpdate", () => {
    const ydoc = new Y.Doc()
    seedDocumentWithTitle(ydoc, "2026-12-05")
    const merged = docFromUpdates(
      Y.encodeStateAsUpdateV2(ydoc),
      titledContentUpdate("2026-12-05")
    )
    expect(titleOf(readDoc(merged))).toBe("2026-12-05")
  })

  it("leaves a title that is already there", () => {
    const ydoc = docFromUpdates(titledContentUpdate("First"))
    seedDocumentWithTitle(ydoc, "Second")
    expect(titleOf(readDoc(ydoc))).toBe("First")
  })

  it("seeds notes as paragraphs after the title", () => {
    const ydoc = docFromUpdates(titledContentUpdate("Plan", "One\n\nTwo"))
    const doc = readDoc(ydoc)
    doc.check()
    expect(doc.childCount).toBe(4)
    expect(doc.child(1).textContent).toBe("One")
    expect(doc.child(3).textContent).toBe("Two")

    const again = new Y.Doc()
    seedDocumentWithTitle(again, "Plan")
    seedDocumentNotes(again, "   ")
    expect(readDoc(again).childCount).toBe(2)
  })

  it("derives a non-zero client id from the title", () => {
    expect(seedClientIdForTitle("2026-12-05")).toBe(
      seedClientIdForTitle("2026-12-05")
    )
    expect(seedClientIdForTitle("a")).not.toBe(seedClientIdForTitle("b"))
    for (const title of ["", "a", "日本語 🥊", "x".repeat(500)]) {
      const id = seedClientIdForTitle(title)
      expect(id).not.toBe(SEED_CLIENT_ID)
      expect(id).toBeGreaterThan(0)
      expect(id).toBeLessThanOrEqual(0x7fffffff)
    }
  })
})

describe("replaceTitleInDoc", () => {
  it("returns only the delta of the rename", () => {
    const server = docFromUpdates(titledContentUpdate("Old"))
    const client = docFromUpdates(titledContentUpdate("Old"))
    const delta = replaceTitleInDoc(server, "New")
    expect(delta.length).toBeGreaterThan(0)
    Y.applyUpdateV2(client, delta)
    expect(titleOf(readDoc(client))).toBe("New")
    expect(readDoc(client).toJSON()).toEqual(readDoc(server).toJSON())
  })

  it("returns an empty update when the title is unchanged", () => {
    const ydoc = docFromUpdates(titledContentUpdate("Same"))
    expect(replaceTitleInDoc(ydoc, "Same")).toEqual(new Uint8Array())
  })

  it("seeds an empty doc before renaming", () => {
    const ydoc = new Y.Doc()
    const delta = replaceTitleInDoc(ydoc, "Fresh")
    expect(titleOf(readDoc(docFromUpdates(delta)))).toBe("Fresh")
  })
})

describe("version gate", () => {
  it("stamps and reads the schema version", () => {
    const ydoc = new Y.Doc()
    expect(docSchemaVersion(ydoc)).toBe(0)
    expect(stampSchemaVersion(ydoc)).toBe(true)
    expect(stampSchemaVersion(ydoc)).toBe(false)
    expect(docSchemaVersion(ydoc)).toBe(SCHEMA_VERSION)
    expect(isNewerSchemaVersion(ydoc)).toBe(false)

    stampSchemaVersion(ydoc, 3)
    ydoc.getMap(META_MAP).set("not-a-version", true)
    ydoc.getMap(META_MAP).set(versionKey(9), false)
    expect(docSchemaVersion(ydoc)).toBe(3)
    expect(isNewerSchemaVersion(ydoc)).toBe(true)
    expect(isNewerSchemaVersion(ydoc, 3)).toBe(false)
  })

  it("reads the version stamped in a diff without applying it", () => {
    const client = docFromUpdates(titledContentUpdate("Doc"))
    stampSchemaVersion(client, 1)
    const before = Y.encodeStateVector(client)
    expect(updateSchemaVersion(Y.encodeStateAsUpdateV2(client))).toBe(1)

    seedDocumentNotes(client, "An edit before the bump")
    stampSchemaVersion(client, 2)
    const diff = Y.diffUpdateV2(Y.encodeStateAsUpdateV2(client), before)
    expect(updateSchemaVersion(diff)).toBe(2)

    const plainEdit = new Y.Doc()
    Y.applyUpdateV2(plainEdit, Y.encodeStateAsUpdateV2(client))
    const sv = Y.encodeStateVector(plainEdit)
    seedDocumentNotes(plainEdit, "No stamp")
    expect(
      updateSchemaVersion(
        Y.diffUpdateV2(Y.encodeStateAsUpdateV2(plainEdit), sv)
      )
    ).toBe(0)
  })

  it("derives content up to its own version and refuses a newer stamp", () => {
    const ydoc = docFromUpdates(titledContentUpdate("Gated", "Body"))
    stampSchemaVersion(ydoc, SCHEMA_VERSION)
    expect(deriveContentFromYDoc(ydoc)).toEqual({
      title: "Gated",
      excerpt: "Body",
      mentions: [],
      fileRefs: [],
    })
    ydoc.getMap(META_MAP).set(versionKey(SCHEMA_VERSION + 1), true)
    expect(deriveContentFromYDoc(ydoc)).toBeNull()
    expect(deriveContentFromYDoc(ydoc, SCHEMA_VERSION + 1)).not.toBeNull()
  })

  it("derives empty content from an empty doc", () => {
    expect(deriveContentFromYDoc(new Y.Doc())).toEqual({
      title: "",
      excerpt: "",
      mentions: [],
      fileRefs: [],
    })
  })
})

describe("content index", () => {
  it("reads title, excerpt and mentions", () => {
    const doc = everyNodeAndMark()
    expect(titleOf(doc)).toBe("Kitchen sink")
    expect(excerptOf(doc)).toBe("plain bolditalicstruckcodelink")
    expect(mentionsOf(doc)).toEqual([
      { targetKey: "activity:act-1", blockId: "b-p" },
      { targetKey: "document:doc-1", blockId: "b-p" },
      { targetKey: "activity:act-2", blockId: "b-p" },
    ])
    expect(contentOf(doc)).toEqual({
      title: titleOf(doc),
      excerpt: excerptOf(doc),
      mentions: mentionsOf(doc),
      fileRefs: fileRefsOf(doc),
    })
  })

  it("shortens a long excerpt and skips empty blocks", () => {
    const doc = s.node("doc", null, [
      s.node("title", null, text("  Spaced  ")),
      plain(""),
      plain("y".repeat(300)),
    ])
    expect(titleOf(doc)).toBe("Spaced")
    const excerpt = excerptOf(doc)
    expect(excerpt).toHaveLength(160)
    expect(excerpt.endsWith("…")).toBe(true)
  })
})

describe("file blocks", () => {
  const ydocOf = (doc: Node) => {
    const ydoc = new Y.Doc()
    prosemirrorToYXmlFragment(doc, ydoc.getXmlFragment(DOCUMENT_FRAGMENT))
    return docFromUpdates(Y.encodeStateAsUpdateV2(ydoc))
  }

  it("round-trips image and file blocks through Yjs with their attrs", () => {
    const doc = s.node("doc", null, [
      s.node("title", null, text("Files")),
      s.node("image", {
        id: "b-img",
        fileId: "f-1",
        caption: "Sunset",
        displayWidth: 480,
      }),
      s.node("file", { id: "b-file", fileId: "f-2", caption: "" }),
    ])
    doc.check()
    const back = roundTrip(doc)
    expect(back.toJSON()).toEqual(doc.toJSON())
    expect(back.child(1).attrs).toEqual({
      id: "b-img",
      fileId: "f-1",
      caption: "Sunset",
      displayWidth: 480,
    })
    expect(back.child(2).attrs).toEqual({
      id: "b-file",
      fileId: "f-2",
      caption: "",
    })
  })

  it("derives fileRefs with block ids and skips blocks without a file", () => {
    const doc = s.node("doc", null, [
      s.node("title", null, text("Files")),
      s.node("image", { id: "b-img", fileId: "f-1" }),
      s.node("image", { id: "b-empty", fileId: null }),
      s.node("bullet_list", { id: "b-ul" }, [
        s.node("list_item", { id: "b-li" }, [
          plain("Nested"),
          s.node("file", { id: "b-nested", fileId: "f-2" }),
        ]),
      ]),
      s.node("file", { fileId: "f-3" }),
    ])
    doc.check()
    expect(deriveContentFromYDoc(ydocOf(doc))?.fileRefs).toEqual([
      { fileId: "f-1", blockId: "b-img" },
      { fileId: "f-2", blockId: "b-nested" },
      { fileId: "f-3", blockId: null },
    ])
    expect(SCHEMA_VERSION).toBe(2)
  })
})

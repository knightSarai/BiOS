import { describe, expect, it } from "vitest"
import * as Y from "yjs"
import { base64ToBytes, bytesToBase64 } from "./base64"
import { computeContentHead } from "./head"
import { diffUpdatesV2, mergeUpdatesV2, rejectUnsafeLinks } from "./yjs"

describe("base64", () => {
  it("matches the platform encoder for every length and byte", () => {
    for (let length = 0; length < 70; length++) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 0xff)
      const encoded = bytesToBase64(bytes)
      expect(encoded).toBe(Buffer.from(bytes).toString("base64"))
      expect(base64ToBytes(encoded)).toEqual(bytes)
    }
  })

  it("rejects anything that is not canonical base64", () => {
    for (const bad of ["A", "AB", "ABC", "AB=C", "A===", "QUJD=", "QU JD", "QUJD\n", "-_8="]) {
      expect(() => base64ToBytes(bad)).toThrow("Invalid base64.")
    }
  })
})

describe("computeContentHead", () => {
  it("ignores order and duplicates, and is empty for no rows", () => {
    expect(computeContentHead([])).toBe("")
    const head = computeContentHead(["b", "a", "c"])
    expect(head).toMatch(/^[0-9a-f]{32}$/)
    expect(computeContentHead(["c", "a", "b", "a"])).toBe(head)
    expect(computeContentHead(["a", "b"])).not.toBe(head)
    expect(computeContentHead(["ab", "c"])).not.toBe(computeContentHead(["a", "bc"]))
  })
})

describe("empty owners", () => {
  it("merge and diff to an update a client can apply", () => {
    for (const update of [
      mergeUpdatesV2([]),
      diffUpdatesV2([], Y.encodeStateVector(new Y.Doc())),
    ]) {
      const ydoc = new Y.Doc()
      expect(() => Y.applyUpdateV2(ydoc, update)).not.toThrow()
      expect(ydoc.store.clients.size).toBe(0)
    }
  })
})

const formattedUpdate = (attributes: Record<string, unknown>) => {
  const ydoc = new Y.Doc()
  const text = new Y.XmlText()
  ydoc.getXmlFragment("content").insert(0, [text])
  text.insert(0, "click", attributes)
  return Y.decodeUpdateV2(Y.encodeStateAsUpdateV2(ydoc))
}

describe("rejectUnsafeLinks", () => {
  it("rejects a link the browser would follow to an unsafe scheme", () => {
    const hrefs = ["javascript:alert(1)", " javascript:alert(1)", "java\tscript:x", "data:,x"]
    for (const href of hrefs) {
      expect(() => rejectUnsafeLinks(formattedUpdate({ link: { href } }))).toThrow(
        "Content update has an unsafe link."
      )
    }
  })

  it("rejects a malformed link value", () => {
    for (const value of [{}, { href: 7 }, "javascript:alert(1)", true, [], { title: "x" }]) {
      expect(() => rejectUnsafeLinks(formattedUpdate({ link: value }))).toThrow(
        "Content update has an unsafe link."
      )
    }
  })

  it("reads a hashed link attribute as a link, as y-prosemirror does", () => {
    expect(() =>
      rejectUnsafeLinks(formattedUpdate({ "link--AAAAAAAA": { href: "javascript:alert(1)" } }))
    ).toThrow("Content update has an unsafe link.")
  })

  it("accepts safe links, other marks and plain text", () => {
    const hrefs = ["https://example.com", "mailto:me@example.com", "/notes/1", "#top", "tel:123"]
    for (const href of hrefs) {
      expect(() => rejectUnsafeLinks(formattedUpdate({ link: { href } }))).not.toThrow()
    }
    expect(() => rejectUnsafeLinks(formattedUpdate({ strong: {} }))).not.toThrow()
    expect(() => rejectUnsafeLinks(formattedUpdate({ linkish: "javascript:x" }))).not.toThrow()
    expect(() => rejectUnsafeLinks(formattedUpdate({}))).not.toThrow()
  })
})

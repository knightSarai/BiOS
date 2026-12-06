import { describe, expect, it } from "vitest"
import * as Y from "yjs"
import { base64ToBytes, bytesToBase64 } from "./base64"
import { computeContentHead } from "./head"
import { diffUpdatesV2, mergeUpdatesV2 } from "./yjs"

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

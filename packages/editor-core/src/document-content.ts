import type { Node, Schema } from "prosemirror-model"
import { prosemirrorToYXmlFragment } from "y-prosemirror"
import * as Y from "yjs"
import { coreSchema } from "./schema"

const DOCUMENT_FRAGMENT = "content"

// Every device writes the same seed (same client id and clock), so Yjs merges
// repeated seeds into one instead of producing two titles.
const SEED_CLIENT_ID = 0

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193
const MAX_CLIENT_ID = 0x7fffffff

const utf8Bytes = (codePoint: number) => {
  if (codePoint < 0x80) return [codePoint]
  if (codePoint < 0x800) {
    return [0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f)]
  }
  if (codePoint < 0x10000) {
    return [
      0xe0 | (codePoint >> 12),
      0x80 | ((codePoint >> 6) & 0x3f),
      0x80 | (codePoint & 0x3f),
    ]
  }
  return [
    0xf0 | (codePoint >> 18),
    0x80 | ((codePoint >> 12) & 0x3f),
    0x80 | ((codePoint >> 6) & 0x3f),
    0x80 | (codePoint & 0x3f),
  ]
}

// Non-zero so a title never shares the skeleton's client id.
const seedClientIdForTitle = (title: string) => {
  let hash = FNV_OFFSET
  for (const char of title) {
    for (const byte of utf8Bytes(char.codePointAt(0) ?? 0)) {
      hash = Math.imul(hash ^ byte, FNV_PRIME) >>> 0
    }
  }
  return (hash % MAX_CLIENT_ID) + 1
}

const emptyDocument = (schema: Schema = coreSchema) => {
  const doc = schema.topNodeType.createAndFill()
  if (!doc)
    throw new Error("The document schema cannot create an empty document")
  return doc
}

let seedUpdate: Uint8Array | undefined

const getSeedUpdate = () => {
  if (seedUpdate) return seedUpdate
  const seed = new Y.Doc()
  seed.clientID = SEED_CLIENT_ID
  prosemirrorToYXmlFragment(
    emptyDocument(),
    seed.getXmlFragment(DOCUMENT_FRAGMENT)
  )
  seedUpdate = Y.encodeStateAsUpdateV2(seed)
  seed.destroy()
  return seedUpdate
}

const seedDocument = (ydoc: Y.Doc) => {
  if (ydoc.getXmlFragment(DOCUMENT_FRAGMENT).length === 0) {
    Y.applyUpdateV2(ydoc, getSeedUpdate())
  }
}

const titleElementOf = (ydoc: Y.Doc) => {
  const titleElement = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).get(0)
  return titleElement instanceof Y.XmlElement ? titleElement : null
}

const textOfTitleElement = (titleElement: Y.XmlElement) =>
  titleElement
    .toArray()
    .map((child) => (child instanceof Y.XmlText ? child.toString() : ""))
    .join("")

const insertTitle = (ydoc: Y.Doc, title: string) => {
  titleElementOf(ydoc)?.insert(0, [new Y.XmlText(title)])
}

// Built on a copy under the title's own client id, so two devices seeding the
// same title into the same pristine skeleton write byte-identical items.
const deterministicTitleUpdate = (ydoc: Y.Doc, title: string) => {
  const scratch = new Y.Doc()
  Y.applyUpdateV2(scratch, Y.encodeStateAsUpdateV2(ydoc))
  scratch.clientID = seedClientIdForTitle(title)
  insertTitle(scratch, title)
  const update = Y.encodeStateAsUpdateV2(scratch, Y.encodeStateVector(ydoc))
  scratch.destroy()
  return update
}

const seedDocumentWithTitle = (ydoc: Y.Doc, title: string) => {
  seedDocument(ydoc)
  const titleElement = titleElementOf(ydoc)
  if (!titleElement || titleElement.length > 0 || !title) return
  // A title emptied by an edit still holds deleted items, which a pristine
  // copy elsewhere lacks; reusing the shared client id there could clash.
  if (titleElement._start === null) {
    Y.applyUpdateV2(ydoc, deterministicTitleUpdate(ydoc, title))
  } else {
    insertTitle(ydoc, title)
  }
}

// Notes replace the seed's empty first paragraph, one paragraph per line.
const seedDocumentNotes = (ydoc: Y.Doc, notes: string) => {
  const lines = notes.trim().split("\n")
  if (lines.join("") === "") return
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const first = fragment.get(1)
  ydoc.transact(() => {
    if (
      fragment.length === 2 &&
      first instanceof Y.XmlElement &&
      first.nodeName === "paragraph" &&
      first.length === 0
    ) {
      fragment.delete(1, 1)
    }
    fragment.insert(
      1,
      lines.map((line) => {
        const paragraph = new Y.XmlElement("paragraph")
        if (line) paragraph.insert(0, [new Y.XmlText(line)])
        return paragraph
      })
    )
  })
}

const titledContentUpdate = (title: string, notes = "") => {
  const ydoc = new Y.Doc()
  seedDocument(ydoc)
  ydoc.clientID = seedClientIdForTitle(title)
  if (title) insertTitle(ydoc, title)
  seedDocumentNotes(ydoc, notes)
  const update = Y.encodeStateAsUpdateV2(ydoc)
  ydoc.destroy()
  return update
}

const replaceTitleInDoc = (ydoc: Y.Doc, title: string) => {
  const updates: Uint8Array[] = []
  const collect = (update: Uint8Array) => updates.push(update)
  ydoc.on("updateV2", collect)
  try {
    seedDocument(ydoc)
    const titleElement = titleElementOf(ydoc)
    if (titleElement && textOfTitleElement(titleElement) !== title) {
      ydoc.transact(() => {
        titleElement.delete(0, titleElement.length)
        if (title) titleElement.insert(0, [new Y.XmlText(title)])
      })
    }
  } finally {
    ydoc.off("updateV2", collect)
  }
  return updates.length === 0 ? new Uint8Array() : Y.mergeUpdatesV2(updates)
}

const titleOf = (doc: Node) => doc.firstChild?.textContent.trim() ?? ""

export {
  DOCUMENT_FRAGMENT,
  emptyDocument,
  replaceTitleInDoc,
  SEED_CLIENT_ID,
  seedClientIdForTitle,
  seedDocument,
  seedDocumentNotes,
  seedDocumentWithTitle,
  titledContentUpdate,
  titleOf,
}

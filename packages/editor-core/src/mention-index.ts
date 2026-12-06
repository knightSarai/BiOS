import type { Node } from "prosemirror-model"
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror"
import type * as Y from "yjs"
import { DOCUMENT_FRAGMENT, titleOf } from "./document-content"
import { coreSchema, SCHEMA_VERSION } from "./schema"
import { isNewerSchemaVersion } from "./version-gate"

type MentionKey = `${"document" | "activity"}:${string}`

type ContentMention = {
  targetKey: MentionKey
  blockId: string | null
}

type ContentFileRef = {
  fileId: string
  blockId: string | null
}

type EditorContent = {
  title: string
  excerpt: string
  mentions: ContentMention[]
  fileRefs: ContentFileRef[]
}

const FILE_NODE_NAMES = new Set(["image", "file"])

const EXCERPT_LENGTH = 160

const mentionKeyOf = (node: Node): MentionKey | null => {
  if (node.type.name === "activity") {
    return `activity:${node.attrs.activityId as string}`
  }
  if (node.type.name === "mention") {
    return `${node.attrs.targetKind as "document" | "activity"}:${node.attrs.targetId as string}`
  }
  return null
}

const excerptOf = (doc: Node) => {
  let excerpt = ""
  doc.forEach((block, _offset, index) => {
    if (index === 0 || excerpt) return
    const text = block.textContent.trim()
    if (text) excerpt = text
  })
  return excerpt.length > EXCERPT_LENGTH
    ? `${excerpt.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…`
    : excerpt
}

const mentionsOf = (doc: Node) => {
  const mentions: ContentMention[] = []
  doc.forEach((block) => {
    const blockId = (block.attrs.id as string | null | undefined) ?? null
    block.descendants((node) => {
      const targetKey = mentionKeyOf(node)
      if (targetKey) mentions.push({ targetKey, blockId })
    })
  })
  return mentions
}

const fileRefsOf = (doc: Node) => {
  const fileRefs: ContentFileRef[] = []
  doc.descendants((node) => {
    if (!FILE_NODE_NAMES.has(node.type.name)) return true
    const fileId = node.attrs.fileId as string | null | undefined
    if (fileId) {
      fileRefs.push({
        fileId,
        blockId: (node.attrs.id as string | null | undefined) ?? null,
      })
    }
    return false
  })
  return fileRefs
}

const contentOf = (doc: Node): EditorContent => ({
  title: titleOf(doc),
  excerpt: excerptOf(doc),
  mentions: mentionsOf(doc),
  fileRefs: fileRefsOf(doc),
})

// A host behind the document's schema would drop the nodes it cannot read.
const deriveContentFromYDoc = (
  ydoc: Y.Doc,
  supportedVersion = SCHEMA_VERSION
): EditorContent | null => {
  if (isNewerSchemaVersion(ydoc, supportedVersion)) return null
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  if (fragment.length === 0) return { title: "", excerpt: "", mentions: [], fileRefs: [] }
  return contentOf(yXmlFragmentToProseMirrorRootNode(fragment, coreSchema))
}

export { contentOf, deriveContentFromYDoc, excerptOf, fileRefsOf, mentionsOf }
export type { ContentFileRef, ContentMention, EditorContent, MentionKey }

import * as Y from "yjs"
import {
  appendContent,
  base64ToBytes,
  bytesToBase64,
  loadContent,
  uuidV7,
  type ContentOwner,
} from "@knight-os/data"
import {
  DOCUMENT_FRAGMENT,
  patchYDocBody,
  replaceYDocBody,
  serializeYDocToMarkdown,
  type ContentPatchOp,
  type MarkdownSerializeOptions,
} from "@knight-os/editor-core"
import type { McpServerContext } from "./context"
import { McpToolError } from "./errors"
import { isAreaAllowed, loadNotebookScope } from "./policy"
import type { ContentPatchInput } from "./shapes"

export type ContentEdit = {
  content?: string
  patch?: ContentPatchInput[]
  expectedHead?: string
  allowDeletingRichBlocks?: boolean
}

const SNIPPET_LENGTH = 400

const referencedIds = (ydoc: Y.Doc) => {
  const activities = new Set<string>()
  const documents = new Set<string>()
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const walker = fragment.createTreeWalker(
    (node) => node instanceof Y.XmlElement && (node.nodeName === "activity" || node.nodeName === "mention")
  )
  for (const node of walker) {
    if (!(node instanceof Y.XmlElement)) continue
    if (node.nodeName === "activity") {
      const id = node.getAttribute("activityId")
      if (typeof id === "string") activities.add(id)
      continue
    }
    const kind = node.getAttribute("targetKind")
    const id = node.getAttribute("targetId")
    if (typeof id !== "string") continue
    if (kind === "activity") activities.add(id)
    if (kind === "document") documents.add(id)
  }
  return { activities: [...activities], documents: [...documents] }
}

export type LabelResolvers = Pick<MarkdownSerializeOptions, "resolveActivity" | "resolveMention">

// Labels for the inline activities and mentions this body holds, so reads and patch anchors
// spell them the same. Anything the token can't see keeps only its id.
export const labelResolvers = async (ctx: McpServerContext, ydoc: Y.Doc): Promise<LabelResolvers> => {
  const refs = referencedIds(ydoc)
  if (refs.activities.length === 0 && refs.documents.length === 0) return {}
  const { repos } = ctx.useCaseContext
  const [activities, documents, notebook] = await Promise.all([
    repos.activities.byIds(refs.activities),
    Promise.all(refs.documents.map((id) => repos.documents.byId(id))),
    refs.documents.length > 0 ? loadNotebookScope(ctx) : Promise.resolve(null),
  ])
  const activityTitles = new Map(
    activities.filter((row) => isAreaAllowed(ctx.scope, row.areaId)).map((row) => [row.id, row.title])
  )
  const documentTitles = new Map(
    documents.flatMap((document) =>
      document && notebook?.canSeeDocument(document) ? [[document.id, document.title] as const] : []
    )
  )
  return {
    resolveActivity: (id) => activityTitles.get(id) || undefined,
    resolveMention: (kind, id) =>
      (kind === "activity" ? activityTitles.get(id) : documentTitles.get(id)) || undefined,
  }
}

export const loadDoc = async (ctx: McpServerContext, owner: ContentOwner) => {
  const loaded = await loadContent(ctx.useCaseContext, { owner })
  const ydoc = new Y.Doc()
  if (!loaded.unchanged) Y.applyUpdateV2(ydoc, base64ToBytes(loaded.update))
  return { ydoc, head: loaded.head }
}

export const readContent = async (
  ctx: McpServerContext,
  owner: ContentOwner,
  options: { includeBlockIds?: boolean } = {}
) => {
  const { ydoc, head } = await loadDoc(ctx, owner)
  try {
    const resolvers = await labelResolvers(ctx, ydoc)
    const { markdown, unsupportedSchema } = serializeYDocToMarkdown(ydoc, {
      ...resolvers,
      includeBlockIds: options.includeBlockIds ?? false,
    })
    return { contentHead: head, markdown, unsupportedSchema }
  } finally {
    ydoc.destroy()
  }
}

type PatchField = Exclude<keyof ContentPatchInput, "op">

const PATCH_FIELDS: Record<ContentPatchInput["op"], readonly PatchField[]> = {
  replace: ["oldText", "newText", "replaceAll"],
  insert_before: ["anchor", "text"],
  insert_after: ["anchor", "text"],
  prepend: ["text"],
  append: ["text"],
  replace_block: ["blockId", "markdown"],
  insert_before_block: ["blockId", "markdown"],
  insert_after_block: ["blockId", "markdown"],
  delete_block: ["blockId"],
}

const patchFieldsError = (opIndex: number, patch: ContentPatchInput, reason: string) =>
  new McpToolError("CONTENT_PATCH_FAILED", `Patch ${opIndex} (${patch.op}) ${reason}.`, {
    nextStep: `Send ${patch.op} with exactly: ${PATCH_FIELDS[patch.op].join(", ")}${patch.op === "replace" ? " (replaceAll optional)" : ""}.`,
    details: { opIndex, reason },
  })

export const toContentPatchOp = (patch: ContentPatchInput, opIndex: number): ContentPatchOp => {
  const allowed: readonly string[] = PATCH_FIELDS[patch.op]
  const stray = Object.keys(patch).filter(
    (key) => key !== "op" && !allowed.includes(key) && patch[key as PatchField] !== undefined
  )
  if (stray.length > 0) throw patchFieldsError(opIndex, patch, `doesn't take ${stray.join(", ")}`)
  const need = (field: Exclude<PatchField, "replaceAll">) => {
    const value = patch[field]
    if (value === undefined) throw patchFieldsError(opIndex, patch, `needs ${field}`)
    return value
  }
  switch (patch.op) {
    case "replace":
      return {
        op: "replace",
        oldText: need("oldText"),
        newText: need("newText"),
        replaceAll: patch.replaceAll,
      }
    case "insert_before":
    case "insert_after":
      return { op: patch.op, anchor: need("anchor"), text: need("text") }
    case "prepend":
    case "append":
      return { op: patch.op, text: need("text") }
    case "replace_block":
    case "insert_before_block":
    case "insert_after_block":
      return { op: patch.op, blockId: need("blockId"), markdown: need("markdown") }
    case "delete_block":
      return { op: "delete_block", blockId: need("blockId") }
  }
}

export const assertExpectedHead = (
  ydoc: Y.Doc,
  head: string,
  expectedHead: string | undefined,
  resolvers: LabelResolvers
) => {
  if (expectedHead === undefined || expectedHead === head) return
  const { markdown } = serializeYDocToMarkdown(ydoc, resolvers)
  throw new McpToolError("CONTENT_CONFLICT", "The body changed since it was read.", {
    nextStep:
      "Re-apply your edit against the fresh body below (or read it again), passing the new contentHead as expectedHead.",
    details: { contentHead: head, snippet: markdown.slice(0, SNIPPET_LENGTH) },
  })
}

export const hasContentEdit = (edit: ContentEdit) =>
  edit.content !== undefined || (edit.patch !== undefined && edit.patch.length > 0)

export const writeContent = async (
  ctx: McpServerContext,
  owner: ContentOwner,
  edit: ContentEdit
) => {
  if (edit.content !== undefined && edit.patch !== undefined) {
    throw new McpToolError("INVALID_ARGUMENTS", "Pass either content or patch, not both.", {
      nextStep: "Use patch for edits to an existing body; content replaces the whole body.",
    })
  }
  const patch = (edit.patch ?? []).map(toContentPatchOp)
  const { ydoc, head } = await loadDoc(ctx, owner)
  try {
    const resolvers = await labelResolvers(ctx, ydoc)
    assertExpectedHead(ydoc, head, edit.expectedHead, resolvers)
    const options = { ...resolvers, allowDeletingRichBlocks: edit.allowDeletingRichBlocks ?? false }
    const delta =
      edit.content !== undefined
        ? replaceYDocBody(ydoc, edit.content, options)
        : patchYDocBody(ydoc, patch, options)
    if (delta.length === 0) return { contentHead: head, changed: false }
    const appended = await appendContent(ctx.useCaseContext, {
      id: uuidV7(),
      owner,
      update: bytesToBase64(delta),
    })
    return { contentHead: appended.head, changed: true }
  } finally {
    ydoc.destroy()
  }
}

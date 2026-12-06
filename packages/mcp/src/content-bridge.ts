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

// Labels for inline activities and mentions, so reads and patch anchors spell them the same.
// Anything the token can't see keeps only its id.
export const labelResolvers = async (
  ctx: McpServerContext
): Promise<Pick<MarkdownSerializeOptions, "resolveActivity" | "resolveMention">> => {
  const { repos } = ctx.useCaseContext
  const [activities, documents, notebook] = await Promise.all([
    repos.activities.list(),
    repos.documents.list(),
    loadNotebookScope(ctx),
  ])
  const activityTitles = new Map(
    activities
      .filter((row) => isAreaAllowed(ctx.scope, row.areaId))
      .map((row) => [row.id, row.title])
  )
  const documentTitles = new Map<string, string>()
  for (const document of documents) {
    if (await notebook.canSeeDocument(document)) documentTitles.set(document.id, document.title)
  }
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
  const [{ ydoc, head }, resolvers] = await Promise.all([loadDoc(ctx, owner), labelResolvers(ctx)])
  try {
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
  resolvers: Awaited<ReturnType<typeof labelResolvers>>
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
  const [{ ydoc, head }, resolvers] = await Promise.all([loadDoc(ctx, owner), labelResolvers(ctx)])
  try {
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

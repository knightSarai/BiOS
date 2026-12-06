import type { Node } from "prosemirror-model"
import {
  prosemirrorToYXmlFragment,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror"
import * as Y from "yjs"
import {
  DOCUMENT_FRAGMENT,
  emptyDocument,
  seedDocument,
} from "./document-content"
import {
  bodyBlocksOf,
  childrenOf,
  fillBlockIds,
  parseMarkdownBlocksWithoutIds,
  randomBlockId,
  serializeBlockList,
  type MarkdownSerializeOptions,
} from "./markdown"
import { coreNodes, coreSchema, SCHEMA_VERSION } from "./schema"
import { isNewerSchemaVersion, stampSchemaVersion } from "./version-gate"

type RichBlockRef = {
  kind: "drawing" | "activity" | "image" | "file"
  id: string
  blockId: string | null
}

class UnsupportedSchemaVersionError extends Error {
  readonly code = "UNSUPPORTED_SCHEMA_VERSION"
  constructor() {
    super(
      `The document uses a schema newer than version ${SCHEMA_VERSION}; refusing to edit it`
    )
    this.name = "UnsupportedSchemaVersionError"
  }
}

class RichContentDeletionError extends Error {
  readonly code = "RICH_CONTENT_DELETION_BLOCKED"
  readonly blocks: RichBlockRef[]
  constructor(blocks: RichBlockRef[]) {
    const list = blocks.map((block) => `${block.kind} ${block.id}`).join(", ")
    super(`The edit would delete rich content (${list})`)
    this.name = "RichContentDeletionError"
    this.blocks = blocks
  }
}

class ContentPatchError extends Error {
  readonly code = "CONTENT_PATCH_FAILED"
  readonly opIndex: number
  readonly reason: string
  constructor(opIndex: number, reason: string) {
    super(`Patch ${opIndex} failed: ${reason}`)
    this.name = "ContentPatchError"
    this.opIndex = opIndex
    this.reason = reason
  }
}

type ContentPatchOp =
  | { op: "replace"; oldText: string; newText: string; replaceAll?: boolean }
  | { op: "insert_before"; anchor: string; text: string }
  | { op: "insert_after"; anchor: string; text: string }
  | { op: "prepend"; text: string }
  | { op: "append"; text: string }
  | { op: "replace_block"; blockId: string; markdown: string }
  | { op: "insert_after_block"; blockId: string; markdown: string }
  | { op: "insert_before_block"; blockId: string; markdown: string }
  | { op: "delete_block"; blockId: string }

type EditYDocOptions = {
  allowDeletingRichBlocks?: boolean
  generateBlockId?: () => string
  maxOps?: number
  resolveActivity?: MarkdownSerializeOptions["resolveActivity"]
  resolveMention?: MarkdownSerializeOptions["resolveMention"]
}

const DEFAULT_MAX_OPS = 50

type Body = { title: Node; blocks: Node[] }

const readBody = (ydoc: Y.Doc): Body => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const doc =
    fragment.length === 0
      ? emptyDocument()
      : yXmlFragmentToProseMirrorRootNode(fragment, coreSchema)
  return {
    title: doc.firstChild ?? coreNodes.title.create(),
    blocks: bodyBlocksOf(doc),
  }
}

const blockIdOf = (node: Node) => {
  const id: unknown = node.attrs.id
  return typeof id === "string" ? id : null
}

const stripIds = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripIds)
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === "id") continue
    out[key] = stripIds(entry)
  }
  return out
}

const contentKey = (node: Node) => JSON.stringify(stripIds(node.toJSON()))
const fullKey = (node: Node) => JSON.stringify(node.toJSON())

const withAttrs = (node: Node, attrs: Record<string, unknown>) =>
  node.type.create({ ...node.attrs, ...attrs }, node.content, node.marks)

// Carries nested ids from the block being rewritten into its rewrite where the
// structure still lines up, so mentions anchored on inner blocks survive.
const inheritIds = (from: Node, into: Node): Node => {
  if (from.type !== into.type || !("id" in into.attrs)) return into
  const id = blockIdOf(into) ?? blockIdOf(from)
  if (into.isTextblock || into.isLeaf) return withAttrs(into, { id })
  const fromChildren = childrenOf(from)
  const children = childrenOf(into).map((child, index) => {
    const source = fromChildren[index]
    return source ? inheritIds(source, child) : child
  })
  return into.type.create({ ...into.attrs, id }, children, into.marks)
}

const MAX_LCS_CELLS = 250_000
const GREEDY_WINDOW = 64

// Past MAX_LCS_CELLS the table would cost too much memory; a forward scan that looks a short
// way ahead for each item still keeps long unchanged runs paired.
const greedyPairs = <T>(
  left: readonly T[],
  right: readonly T[],
  equal: (a: T, b: T) => boolean,
  start: number,
  leftEnd: number,
  rightEnd: number
) => {
  const pairs: [number, number][] = []
  let j = start
  for (let i = start; i < leftEnd && j < rightEnd; i++) {
    const limit = Math.min(rightEnd, j + GREEDY_WINDOW)
    for (let k = j; k < limit; k++) {
      if (equal(left[i] as T, right[k] as T)) {
        pairs.push([i, k])
        j = k + 1
        break
      }
    }
  }
  return pairs
}

const lcsPairs = <T>(
  left: readonly T[],
  right: readonly T[],
  equal: (a: T, b: T) => boolean
) => {
  let start = 0
  while (
    start < left.length &&
    start < right.length &&
    equal(left[start] as T, right[start] as T)
  ) {
    start++
  }
  let leftEnd = left.length
  let rightEnd = right.length
  while (
    leftEnd > start &&
    rightEnd > start &&
    equal(left[leftEnd - 1] as T, right[rightEnd - 1] as T)
  ) {
    leftEnd--
    rightEnd--
  }
  const pairs: [number, number][] = []
  for (let i = 0; i < start; i++) pairs.push([i, i])
  const rows = leftEnd - start
  const cols = rightEnd - start
  if (rows * cols > MAX_LCS_CELLS) {
    pairs.push(...greedyPairs(left, right, equal, start, leftEnd, rightEnd))
    for (let k = 0; k < left.length - leftEnd; k++) {
      pairs.push([leftEnd + k, rightEnd + k])
    }
    return pairs
  }
  const table = new Uint32Array((rows + 1) * (cols + 1))
  const at = (i: number, j: number) => table[i * (cols + 1) + j] ?? 0
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i * (cols + 1) + j] = equal(
        left[start + i] as T,
        right[start + j] as T
      )
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (equal(left[start + i] as T, right[start + j] as T)) {
      pairs.push([start + i, start + j])
      i++
      j++
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      i++
    } else {
      j++
    }
  }
  for (let k = 0; k < left.length - leftEnd; k++) {
    pairs.push([leftEnd + k, rightEnd + k])
  }
  return pairs
}

// Parsed blocks lose ids the markdown did not spell out. Blocks that read back
// identical reuse the original node outright; a rewritten block keeps the id
// of the same-kind block it replaced in the same gap.
const reconcile = (
  previous: readonly Node[],
  parsed: readonly Node[]
): Node[] => {
  const result: (Node | null)[] = parsed.map(() => null)
  const usedOld = new Set<number>()
  const oldById = new Map<string, number>()
  previous.forEach((node, index) => {
    const id = blockIdOf(node)
    if (id !== null && !oldById.has(id)) oldById.set(id, index)
  })

  const seenExplicit = new Set<string>()
  parsed.forEach((node, index) => {
    const id = blockIdOf(node)
    if (id === null || seenExplicit.has(id)) return
    seenExplicit.add(id)
    const oldIndex = oldById.get(id)
    const old = oldIndex === undefined ? undefined : previous[oldIndex]
    if (oldIndex === undefined || !old || old.type !== node.type) return
    usedOld.add(oldIndex)
    result[index] =
      contentKey(old) === contentKey(node) ? old : inheritIds(old, node)
  })

  const freeNew = parsed
    .map((_, index) => index)
    .filter((index) => result[index] === null)
  const freeOld = previous
    .map((_, index) => index)
    .filter((index) => !usedOld.has(index))
  const newKeys = freeNew.map((index) => contentKey(parsed[index] as Node))
  const oldKeys = freeOld.map((index) => contentKey(previous[index] as Node))
  const explicitIdOf = (newIndex: number) => {
    const id = blockIdOf(parsed[newIndex] as Node)
    return id !== null && !oldById.has(id) ? id : null
  }
  for (const [o, n] of lcsPairs(
    oldKeys.map((key, i) => ({ key, i })),
    newKeys.map((key, i) => ({ key, i })),
    (a, b) => a.key === b.key
  )) {
    const oldIndex = freeOld[o] as number
    const newIndex = freeNew[n] as number
    if (explicitIdOf(newIndex) !== null) continue
    usedOld.add(oldIndex)
    result[newIndex] = previous[oldIndex] as Node
  }

  const anchors: [number, number][] = []
  result.forEach((node, newIndex) => {
    if (node === null) return
    const oldIndex = previous.indexOf(node)
    const id = blockIdOf(node)
    const byId = id === null ? undefined : oldById.get(id)
    const resolved = oldIndex !== -1 ? oldIndex : byId
    if (resolved !== undefined) anchors.push([resolved, newIndex])
  })
  const monotonic: [number, number][] = []
  for (const anchor of anchors) {
    const last = monotonic[monotonic.length - 1]
    if (!last || anchor[0] > last[0]) monotonic.push(anchor)
  }
  const bounds: [number, number][] = [
    [-1, -1],
    ...monotonic,
    [previous.length, parsed.length],
  ]
  for (let k = 0; k + 1 < bounds.length; k++) {
    const [oldFrom, newFrom] = bounds[k] as [number, number]
    const [oldTo, newTo] = bounds[k + 1] as [number, number]
    const gapOld: number[] = []
    for (let o = oldFrom + 1; o < oldTo; o++) {
      if (!usedOld.has(o)) gapOld.push(o)
    }
    for (let n = newFrom + 1; n < newTo; n++) {
      const node = parsed[n] as Node
      if (result[n] !== null || blockIdOf(node) !== null) continue
      const match = gapOld.findIndex(
        (o) => (previous[o] as Node).type === node.type
      )
      if (match === -1) continue
      const [oldIndex] = gapOld.splice(0, match + 1).slice(-1)
      if (oldIndex === undefined) continue
      usedOld.add(oldIndex)
      result[n] = inheritIds(previous[oldIndex] as Node, node)
    }
  }

  return result.map((node, index) => node ?? (parsed[index] as Node))
}

// Ids only change on blocks this edit wrote, never on untouched originals.
const finalizeIds = (
  blocks: readonly Node[],
  originals: ReadonlySet<Node>,
  generate: () => string
) => {
  const seen = new Set<string>()
  const collect = (node: Node) => {
    node.descendants((child) => {
      const id = blockIdOf(child)
      if (id !== null) seen.add(id)
      return !child.isTextblock
    })
    const id = blockIdOf(node)
    if (id !== null) seen.add(id)
  }
  for (const block of blocks) if (originals.has(block)) collect(block)

  const unique = () => {
    let id = generate()
    while (seen.has(id)) id = generate()
    return id
  }
  const fix = (node: Node): Node => {
    if (!("id" in node.attrs)) return node
    const current = blockIdOf(node)
    const id = current === null || seen.has(current) ? unique() : current
    seen.add(id)
    if (node.isTextblock || node.isLeaf) {
      return id === current ? node : withAttrs(node, { id })
    }
    return node.type.create(
      { ...node.attrs, id },
      childrenOf(node).map(fix),
      node.marks
    )
  }
  return blocks.map((block) =>
    originals.has(block) ? block : fillBlockIds(fix(block), generate)
  )
}

const richRefsOf = (blocks: readonly Node[]) => {
  const refs: RichBlockRef[] = []
  for (const block of blocks) {
    const blockId = blockIdOf(block)
    const visit = (node: Node) => {
      if (node.type === coreNodes.drawing) {
        const id = (node.attrs.drawingId as string | null) ?? blockIdOf(node)
        if (id !== null) refs.push({ kind: "drawing", id, blockId })
      } else if (node.type === coreNodes.image || node.type === coreNodes.file) {
        const id = (node.attrs.fileId as string | null) ?? blockIdOf(node)
        const kind = node.type === coreNodes.image ? "image" : "file"
        if (id !== null) refs.push({ kind, id, blockId })
      } else if (node.type === coreNodes.activity) {
        refs.push({
          kind: "activity",
          id: node.attrs.activityId as string,
          blockId,
        })
      }
    }
    visit(block)
    block.descendants((node) => {
      visit(node)
    })
  }
  return refs
}

const removedRichRefs = (before: readonly Node[], after: readonly Node[]) => {
  const remaining = new Map<string, number>()
  for (const ref of richRefsOf(after)) {
    const key = `${ref.kind}:${ref.id}`
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const removed: RichBlockRef[] = []
  for (const ref of richRefsOf(before)) {
    const key = `${ref.kind}:${ref.id}`
    const left = remaining.get(key) ?? 0
    if (left > 0) remaining.set(key, left - 1)
    else removed.push(ref)
  }
  return removed
}

const drawingsIn = (blocks: readonly Node[]) => {
  const drawings = new Map<string, string | null>()
  for (const block of blocks) {
    const visit = (node: Node) => {
      const drawingId = node.attrs.drawingId as string | null | undefined
      if (node.type === coreNodes.drawing && drawingId) {
        drawings.set(drawingId, node.attrs.snapshot as string | null)
      }
    }
    visit(block)
    block.descendants((node) => {
      visit(node)
    })
  }
  return drawings
}

type EditContext = {
  existingDrawings: ReadonlyMap<string, string | null>
  serializeOptions: MarkdownSerializeOptions
}

const parseFragment = (markdown: string, context: EditContext) =>
  markdown.trim() === ""
    ? []
    : parseMarkdownBlocksWithoutIds(markdown, {
        existingDrawings: context.existingDrawings,
      })

const countOccurrences = (haystack: string, needle: string) => {
  let count = 0
  for (
    let index = haystack.indexOf(needle);
    index !== -1;
    index = haystack.indexOf(needle, index + needle.length)
  ) {
    count++
  }
  return count
}

const editMarkdown = (
  markdown: string,
  patch: Extract<
    ContentPatchOp,
    { op: "replace" | "insert_before" | "insert_after" | "prepend" | "append" }
  >,
  opIndex: number
) => {
  switch (patch.op) {
    case "prepend":
      return markdown ? `${patch.text}\n\n${markdown}` : patch.text
    case "append":
      return markdown ? `${markdown}\n\n${patch.text}` : patch.text
    case "replace": {
      if (!patch.oldText) {
        throw new ContentPatchError(opIndex, "oldText must not be empty")
      }
      const count = countOccurrences(markdown, patch.oldText)
      if (count === 0) {
        throw new ContentPatchError(opIndex, "oldText was not found")
      }
      if (count > 1 && !patch.replaceAll) {
        throw new ContentPatchError(
          opIndex,
          `oldText matches ${count} times; make it unique or set replaceAll`
        )
      }
      return patch.replaceAll
        ? markdown.split(patch.oldText).join(patch.newText)
        : markdown.replace(patch.oldText, () => patch.newText)
    }
    case "insert_before":
    case "insert_after": {
      if (!patch.anchor) {
        throw new ContentPatchError(opIndex, "anchor must not be empty")
      }
      const count = countOccurrences(markdown, patch.anchor)
      if (count !== 1) {
        throw new ContentPatchError(
          opIndex,
          count === 0
            ? "anchor was not found"
            : `anchor matches ${count} times; make it unique`
        )
      }
      const at = markdown.indexOf(patch.anchor)
      const split =
        patch.op === "insert_before" ? at : at + patch.anchor.length
      return markdown.slice(0, split) + patch.text + markdown.slice(split)
    }
  }
}

const applyPatch = (
  blocks: Node[],
  patch: ContentPatchOp,
  opIndex: number,
  context: EditContext
): Node[] => {
  switch (patch.op) {
    case "replace":
    case "insert_before":
    case "insert_after":
    case "prepend":
    case "append": {
      const [only] = blocks
      const isSingleEmpty =
        blocks.length === 1 &&
        only !== undefined &&
        only.type === coreNodes.paragraph &&
        only.childCount === 0
      const markdown = isSingleEmpty
        ? ""
        : serializeBlockList(blocks, context.serializeOptions)
      const edited = editMarkdown(markdown, patch, opIndex)
      return reconcile(blocks, parseFragment(edited, context))
    }
    case "replace_block":
    case "insert_after_block":
    case "insert_before_block":
    case "delete_block": {
      const index = blocks.findIndex((block) => blockIdOf(block) === patch.blockId)
      const target = blocks[index]
      if (index === -1 || !target) {
        throw new ContentPatchError(opIndex, `block ${patch.blockId} was not found`)
      }
      if (patch.op === "delete_block") {
        return [...blocks.slice(0, index), ...blocks.slice(index + 1)]
      }
      const parsed = parseFragment(patch.markdown, context)
      if (patch.op === "replace_block") {
        const replacement = reconcile([target], parsed)
        return [...blocks.slice(0, index), ...replacement, ...blocks.slice(index + 1)]
      }
      if (parsed.length === 0) {
        throw new ContentPatchError(opIndex, "markdown must not be empty")
      }
      const at = patch.op === "insert_after_block" ? index + 1 : index
      return [...blocks.slice(0, at), ...parsed, ...blocks.slice(at)]
    }
  }
}

const toYElements = (nodes: readonly Node[]) => {
  if (nodes.length === 0) return []
  const scratch = new Y.Doc()
  const fragment = scratch.getXmlFragment(DOCUMENT_FRAGMENT)
  prosemirrorToYXmlFragment(coreSchema.topNodeType.create(null, nodes), fragment)
  const elements = fragment
    .toArray()
    .map((child) => (child instanceof Y.XmlElement ? child.clone() : null))
    .filter((child) => child !== null)
  scratch.destroy()
  return elements
}

const diffSteps = (before: readonly Node[], after: readonly Node[]) => {
  const beforeKeys = before.map(fullKey)
  const afterKeys = after.map(fullKey)
  const pairs = lcsPairs(beforeKeys, afterKeys, (a, b) => a === b)
  const steps: { deleteAt: number; deleteCount: number; insert: Node[] }[] = []
  let oldCursor = 0
  let newCursor = 0
  const anchors: [number, number][] = [...pairs, [before.length, after.length]]
  for (const [oldIndex, newIndex] of anchors) {
    const deleteCount = oldIndex - oldCursor
    const insert = after.slice(newCursor, newIndex)
    if (deleteCount > 0 || insert.length > 0) {
      steps.push({ deleteAt: oldCursor, deleteCount, insert })
    }
    oldCursor = oldIndex + 1
    newCursor = newIndex + 1
  }
  return steps
}

// A rewritten textblock that keeps its type and id is edited where it stands, so a
// collaborator typing in the same paragraph merges with it and relative positions in the
// untouched text stay valid.
const isInPlaceEdit = (old: Node | undefined, next: Node | undefined) =>
  old !== undefined &&
  next !== undefined &&
  old.isTextblock &&
  old.type === next.type &&
  blockIdOf(old) !== null &&
  blockIdOf(old) === blockIdOf(next)

const editInPlace = (ydoc: Y.Doc, element: Y.XmlElement, node: Node) => {
  updateYFragment(ydoc, element, node, { mapping: new Map(), isOMark: new Map() })
}

const ensureBody = (blocks: Node[]) =>
  blocks.length ? blocks : [coreNodes.paragraph.create()]

const assertValid = (title: Node, blocks: readonly Node[]) => {
  coreSchema.topNodeType.create(null, [title, ...blocks]).check()
}

const commitBody = (
  ydoc: Y.Doc,
  before: Body,
  after: readonly Node[],
  options: EditYDocOptions
) => {
  if (!options.allowDeletingRichBlocks) {
    const removed = removedRichRefs(before.blocks, after)
    if (removed.length) throw new RichContentDeletionError(removed)
  }
  assertValid(before.title, after)
  const steps = diffSteps(before.blocks, after)

  const updates: Uint8Array[] = []
  const collect = (update: Uint8Array) => updates.push(update)
  ydoc.on("updateV2", collect)
  try {
    // One transaction, so a fresh document's seed and body land as a single update.
    ydoc.transact(() => {
      seedDocument(ydoc)
      if (!steps.length) return
      const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
      let shift = 0
      for (const step of steps) {
        const at = 1 + step.deleteAt + shift
        const olds = before.blocks.slice(step.deleteAt, step.deleteAt + step.deleteCount)
        const inPlace =
          step.deleteCount === step.insert.length &&
          olds.every((old, index) => isInPlaceEdit(old, step.insert[index]))
        const elements = inPlace
          ? olds.map((_, index) => fragment.get(at + index))
          : []
        if (inPlace && elements.every((each) => each instanceof Y.XmlElement)) {
          elements.forEach((element, index) => {
            const node = step.insert[index]
            if (element instanceof Y.XmlElement && node) editInPlace(ydoc, element, node)
          })
          continue
        }
        if (step.deleteCount) fragment.delete(at, step.deleteCount)
        if (step.insert.length) fragment.insert(at, toYElements(step.insert))
        shift += step.insert.length - step.deleteCount
      }
      stampSchemaVersion(ydoc, SCHEMA_VERSION)
    })
  } finally {
    ydoc.off("updateV2", collect)
  }
  return updates.length === 0 ? new Uint8Array() : Y.mergeUpdatesV2(updates)
}

const guardSchema = (ydoc: Y.Doc) => {
  if (isNewerSchemaVersion(ydoc, SCHEMA_VERSION)) {
    throw new UnsupportedSchemaVersionError()
  }
}

const finalize = (
  before: Body,
  blocks: Node[],
  options: EditYDocOptions
) => {
  const generate = options.generateBlockId ?? randomBlockId
  const originals = new Set(before.blocks)
  const body = ensureBody(blocks)
  const settled =
    body === blocks ? body : reconcile(before.blocks, body)
  return finalizeIds(settled, originals, generate)
}

const replaceYDocBody = (
  ydoc: Y.Doc,
  markdown: string,
  options: EditYDocOptions = {}
) => {
  guardSchema(ydoc)
  const before = readBody(ydoc)
  const parsed = parseFragment(markdown, {
    existingDrawings: drawingsIn(before.blocks),
    serializeOptions: {},
  })
  const blocks = reconcile(before.blocks, ensureBody(parsed))
  return commitBody(ydoc, before, finalize(before, blocks, options), options)
}

const patchYDocBody = (
  ydoc: Y.Doc,
  patches: readonly ContentPatchOp[],
  options: EditYDocOptions = {}
) => {
  guardSchema(ydoc)
  const maxOps = options.maxOps ?? DEFAULT_MAX_OPS
  if (patches.length > maxOps) {
    throw new ContentPatchError(
      maxOps,
      `too many operations (${patches.length}); the limit is ${maxOps}`
    )
  }
  const before = readBody(ydoc)
  const context: EditContext = {
    existingDrawings: drawingsIn(before.blocks),
    serializeOptions: {
      resolveActivity: options.resolveActivity,
      resolveMention: options.resolveMention,
    },
  }
  let blocks = before.blocks
  patches.forEach((patch, opIndex) => {
    blocks = applyPatch(blocks, patch, opIndex, context)
  })
  return commitBody(ydoc, before, finalize(before, blocks, options), options)
}

export {
  ContentPatchError,
  patchYDocBody,
  replaceYDocBody,
  RichContentDeletionError,
  UnsupportedSchemaVersionError,
}
export type { ContentPatchOp, EditYDocOptions, RichBlockRef }

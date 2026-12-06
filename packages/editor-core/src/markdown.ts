import type { Mark, Node } from "prosemirror-model"
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror"
import type * as Y from "yjs"
import { DOCUMENT_FRAGMENT } from "./document-content"
import { isSafeHref } from "./links"
import { coreMarks, coreNodes, coreSchema, SCHEMA_VERSION } from "./schema"
import { isNewerSchemaVersion } from "./version-gate"

type MentionTargetKind = "document" | "activity"

type MarkdownSerializeOptions = {
  includeBlockIds?: boolean
  resolveActivity?: (activityId: string) => string | undefined
  resolveMention?: (
    targetKind: MentionTargetKind,
    targetId: string
  ) => string | undefined
}

type MarkdownParseOptions = {
  existingDrawings?: ReadonlyMap<string, string | null>
  generateBlockId?: () => string
}

type CryptoGlobal = { crypto: { randomUUID: () => string } }

// Same shape as the web editor's block ids.
const randomBlockId = () =>
  (globalThis as typeof globalThis & CryptoGlobal).crypto
    .randomUUID()
    .replaceAll("-", "")
    .slice(0, 12)

const BLOCK_ID_COMMENT = /^\s*<!--\s*b:(\S+?)\s*-->\s*$/
const EMPTY_PARAGRAPH = "<p></p>"

const escapeAttr = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")

// Tag attributes stay on the tag's one line.
const escapeLineAttr = (value: string) =>
  escapeAttr(value).replaceAll("\n", "&#10;").replaceAll("\r", "&#13;")

const fileBlockTag = (tag: "bios-image" | "bios-file", attrs: [string, string | null][]) =>
  `<${tag}${attrs
    .flatMap(([name, value]) => (value ? [` ${name}="${escapeLineAttr(value)}"`] : []))
    .join("")} />`

const escapeHtmlText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\r", "&#13;")

const ENTITY_LIKE = /&(?=#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi

const escapeEntities = (value: string) => value.replace(ENTITY_LIKE, "\\&")

const escapeText = (value: string) =>
  escapeEntities(value.replace(/[\\*_~`[\]<>]/g, (char) => `\\${char}`))
    .replaceAll("\n", "&#10;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\t", "&#9;")

const encodeSpaces = (spaces: string) =>
  spaces.replace(/[ \t]/g, (char) => (char === " " ? "&#32;" : "&#9;"))

// Block parsing strips a textblock line's outer whitespace and reads some
// line starts as block markers, so those spots are spelled unambiguously.
const guardLine = (line: string) =>
  line
    .replace(/^[ \t]+/, encodeSpaces)
    .replace(/[ \t]+$/, encodeSpaces)
    .replace(/^([#+=|-])/, "\\$1")
    .replace(/^(\d+)([.)])/, "$1\\$2")

const backtickFence = (content: string, minimum: number) => {
  let longest = 0
  for (const run of content.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length)
  }
  return "`".repeat(Math.max(minimum, longest + 1))
}

const codeSpan = (content: string) => {
  const fence = backtickFence(content, 1)
  const pad =
    content.startsWith("`") ||
    content.endsWith("`") ||
    (/^ .* $/s.test(content) && content.trim() !== "")
  const inner = pad ? ` ${content} ` : content
  return `${fence}${inner}${fence}`
}

type InlineMode = "markdown" | "html"

const markTags: Record<"strong" | "em" | "strike", [string, string]> = {
  strong: ["**", "<strong>"],
  em: ["*", "<em>"],
  strike: ["~~", "<s>"],
}

const openMark = (mark: Mark, mode: InlineMode) => {
  const name = mark.type.name
  if (name === "link") return "["
  if (name === "strong" || name === "em" || name === "strike") {
    const [md, html] = markTags[name]
    return mode === "markdown" ? md : html
  }
  return ""
}

// Escaped before entity-like spans are, so the backslash an entity escape adds stays single.
const linkDestination = (href: string) =>
  /[\s()<>]/.test(href)
    ? `<${escapeEntities(href.replace(/[<>\\]/g, (char) => `\\${char}`))}>`
    : escapeEntities(href.replace(/\\/g, "\\\\"))

const closeMark = (mark: Mark, mode: InlineMode) => {
  const name = mark.type.name
  if (name === "link") {
    return `](${linkDestination(mark.attrs.href as string)})`
  }
  if (name === "strong" || name === "em" || name === "strike") {
    const [md, html] = markTags[name]
    return mode === "markdown" ? md : `</${html.slice(1)}`
  }
  return ""
}

const atomTag = (node: Node, options: MarkdownSerializeOptions) => {
  if (node.type === coreNodes.activity) {
    const id = node.attrs.activityId as string
    const label = options.resolveActivity?.(id)
    return label
      ? `<bios-activity id="${escapeAttr(id)}">${escapeHtmlText(label)}</bios-activity>`
      : `<bios-activity id="${escapeAttr(id)}" />`
  }
  const kind = node.attrs.targetKind as MentionTargetKind
  const id = node.attrs.targetId as string
  const label = options.resolveMention?.(kind, id)
  const attrs = `kind="${escapeAttr(kind)}" id="${escapeAttr(id)}"`
  return label
    ? `<bios-mention ${attrs}>${escapeHtmlText(label)}</bios-mention>`
    : `<bios-mention ${attrs} />`
}

type InlineLayout = "multiline" | "single"

const serializeInlineWith = (
  block: Node,
  options: MarkdownSerializeOptions,
  mode: InlineMode,
  layout: InlineLayout
) => {
  let out = ""
  const active: Mark[] = []
  const closeTo = (depth: number) => {
    while (active.length > depth) {
      const mark = active.pop()
      if (mark) out += closeMark(mark, mode)
    }
  }
  block.forEach((child, _offset, index) => {
    const marks =
      child.isText || child.type === coreNodes.hard_break ? child.marks : []
    let keep = 0
    while (
      keep < active.length &&
      keep < marks.length &&
      active[keep]?.eq(marks[keep] as Mark)
    ) {
      keep++
    }
    closeTo(keep)
    const code = marks.find((mark) => mark.type === coreMarks.code)
    for (const mark of marks.slice(keep)) {
      if (mark.type === coreMarks.code) continue
      out += openMark(mark, mode)
      active.push(mark)
    }
    if (child.isText) {
      const value = child.text ?? ""
      if (code) {
        // A code span reads a line break as a space, so one holding a break is a tag.
        out +=
          mode === "markdown" && !/[\r\n]/.test(value)
            ? codeSpan(value)
            : `<code>${escapeHtmlText(value)}</code>`
      } else {
        out += escapeText(value)
      }
    } else if (child.type === coreNodes.hard_break) {
      // A trailing backslash break would leave an empty last line, which
      // ends the paragraph before the break is read.
      const last = index === block.childCount - 1
      out +=
        layout === "single" || mode === "html" || last ? "<br>" : "\\\n"
    } else {
      out += atomTag(child, options)
    }
  })
  closeTo(0)
  return out.split("\n").map(guardLine).join("\n")
}

const serializeInline = (
  block: Node,
  options: MarkdownSerializeOptions,
  layout: InlineLayout = "multiline"
) => {
  const markdown = serializeInlineWith(block, options, "markdown", layout)
  // Emphasis delimiters cannot hug whitespace or some punctuation; when the
  // markdown spelling would not read back the same, fall back to tags.
  const back = parseInline(markdown)
  if (block.type.create(null, back).content.eq(block.content)) return markdown
  return serializeInlineWith(block, options, "html", layout)
}

const indentLines = (text: string, indent: string) =>
  text
    .split("\n")
    .map((line) => (line ? indent + line : line))
    .join("\n")

const childrenOf = (node: Node) => {
  const children: Node[] = []
  node.forEach((child) => children.push(child))
  return children
}

// A break in the item's first paragraph continues on an indented line, so the item reads
// back whole instead of ending at the break.
const serializeListItem = (
  item: Node,
  marker: string,
  indentWidth: number,
  options: MarkdownSerializeOptions
) => {
  const indent = " ".repeat(indentWidth)
  const [first, ...rest] = childrenOf(item)
  const head =
    first && first.type === coreNodes.paragraph && first.childCount > 0
      ? serializeInline(first, options)
          .split("\n")
          .map((line, index) => (index === 0 ? `${marker} ${line}` : indent + line))
          .join("\n")
      : marker
  const tail = first && first.type !== coreNodes.paragraph ? [first, ...rest] : rest
  const body = tail.length
    ? indentLines(serializeSequence(tail, options), indent)
    : ""
  return body ? `${head}\n\n${body}` : head
}

const isTight = (list: Node) =>
  childrenOf(list).every((item) => item.childCount <= 1)

const LIST_TYPES = new Set(["bullet_list", "ordered_list", "task_list"])

const listFamily = (node: Node) =>
  node.type === coreNodes.ordered_list ? "ordered" : "bullet"

// Adjacent lists of one kind would read back as a single list unless the
// second switches bullet character or ordered delimiter.
const serializeList = (
  list: Node,
  options: MarkdownSerializeOptions,
  alternate: boolean
) => {
  const bullet = alternate ? "*" : "-"
  const items = childrenOf(list).map((item, index) => {
    if (list.type === coreNodes.ordered_list) {
      const number = (list.attrs.order as number) + index
      const marker = `${number}${alternate ? ")" : "."}`
      return serializeListItem(item, marker, marker.length + 1, options)
    }
    if (list.type === coreNodes.task_list) {
      const box = item.attrs.checked ? "[x]" : "[ ]"
      return serializeListItem(item, `${bullet} ${box}`, 2, options)
    }
    return serializeListItem(item, bullet, 2, options)
  })
  return items.join(isTight(list) ? "\n" : "\n\n")
}

const MERMAID_INFO = "mermaid"

// A code block whose language is "mermaid" spells it with an entity, so it reads back as code
// rather than as a diagram; other renderers still decode it to "mermaid".
const codeInfo = (language: string) => {
  const escaped = escapeEntities(language.replaceAll("\\", "\\\\")).replaceAll("`", "&#96;")
  return language === MERMAID_INFO ? `&#109;${escaped.slice(1)}` : escaped
}

const fencedCode = (info: string, content: string) => {
  const fence = backtickFence(content, 3)
  return content
    ? `${fence}${info}\n${content}\n${fence}`
    : `${fence}${info}\n${fence}`
}

const isEmptyParagraph = (node: Node) =>
  node.type === coreNodes.paragraph && node.childCount === 0

const serializeBlock = (
  node: Node,
  options: MarkdownSerializeOptions,
  alternate: boolean
): string => {
  switch (node.type.name) {
    case "paragraph":
      return node.childCount === 0
        ? EMPTY_PARAGRAPH
        : serializeInline(node, options)
    case "heading": {
      const hashes = "#".repeat(node.attrs.level as number)
      if (node.childCount === 0) return hashes
      const inline = serializeInline(node, options, "single").replace(
        /(^|[ \t])(#+)$/,
        "$1\\$2"
      )
      return `${hashes} ${inline}`
    }
    case "blockquote":
      return serializeSequence(childrenOf(node), options)
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n")
    case "code_block":
      return fencedCode(codeInfo(node.attrs.language as string), node.textContent)
    case "mermaid":
      return fencedCode(MERMAID_INFO, node.textContent)
    case "horizontal_rule":
      return "---"
    case "drawing": {
      const drawingId = node.attrs.drawingId as string | null
      return drawingId === null
        ? "<bios-drawing />"
        : `<bios-drawing id="${escapeAttr(drawingId)}" />`
    }
    case "image": {
      const width = node.attrs.displayWidth as number | null
      return fileBlockTag("bios-image", [
        ["id", node.attrs.fileId as string | null],
        ["caption", node.attrs.caption as string],
        ["width", width === null ? null : String(width)],
      ])
    }
    case "file":
      return fileBlockTag("bios-file", [
        ["id", node.attrs.fileId as string | null],
        ["caption", node.attrs.caption as string],
      ])
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return serializeList(node, options, alternate)
    case "collapsible": {
      const [summary, ...rest] = childrenOf(node)
      const summaryText =
        summary && summary.type === coreNodes.paragraph
          ? serializeInline(summary, options, "single")
          : ""
      const inner = rest.length
        ? `\n${serializeSequence(rest, options)}\n`
        : ""
      const open = node.attrs.open ? " open" : ""
      return `<details${open}>\n<summary>${summaryText}</summary>\n${inner}</details>`
    }
    default:
      return ""
  }
}

function serializeSequence(
  blocks: readonly Node[],
  options: MarkdownSerializeOptions,
  includeBlockIds = false
): string {
  const parts: string[] = []
  let previous: Node | null = null
  let alternate = false
  for (const block of blocks) {
    const id = block.attrs.id as string | null | undefined
    const comment = includeBlockIds && id ? `<!-- b:${id} -->\n` : ""
    const continuesList =
      previous !== null &&
      !comment &&
      LIST_TYPES.has(previous.type.name) &&
      LIST_TYPES.has(block.type.name) &&
      listFamily(previous) === listFamily(block)
    alternate = continuesList ? !alternate : false
    parts.push(comment + serializeBlock(block, options, alternate))
    previous = block
  }
  return parts.join("\n\n")
}

const serializeBlockList = (
  blocks: readonly Node[],
  options: MarkdownSerializeOptions = {}
) => serializeSequence(blocks, options, options.includeBlockIds === true)

const bodyBlocksOf = (doc: Node) => childrenOf(doc).slice(1)

const serializeBodyToMarkdown = (
  doc: Node,
  options: MarkdownSerializeOptions = {}
) => {
  const blocks = bodyBlocksOf(doc)
  const [only] = blocks
  if (
    blocks.length === 1 &&
    only &&
    isEmptyParagraph(only) &&
    !options.includeBlockIds
  ) {
    return ""
  }
  return serializeBlockList(blocks, options)
}

const serializeYDocToMarkdown = (
  ydoc: Y.Doc,
  options: MarkdownSerializeOptions = {}
) => {
  if (isNewerSchemaVersion(ydoc, SCHEMA_VERSION)) {
    return { title: "", markdown: "", unsupportedSchema: true }
  }
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  if (fragment.length === 0) {
    return { title: "", markdown: "", unsupportedSchema: false }
  }
  const doc = yXmlFragmentToProseMirrorRootNode(fragment, coreSchema)
  return {
    title: doc.firstChild?.textContent ?? "",
    markdown: serializeBodyToMarkdown(doc, options),
    unsupportedSchema: false,
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

const ENTITY = /^&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]*));/i

const decodeEntityAt = (src: string, index: number) => {
  const match = ENTITY.exec(src.slice(index))
  if (!match) return null
  const [whole, decimal, hex, name] = match
  if (decimal !== undefined || hex !== undefined) {
    const code = decimal !== undefined ? Number(decimal) : parseInt(hex ?? "", 16)
    if (code === 0 || code > 0x10ffff) return { text: "�", length: whole.length }
    return { text: String.fromCodePoint(code), length: whole.length }
  }
  const named = NAMED_ENTITIES[(name ?? "").toLowerCase()]
  return named === undefined ? null : { text: named, length: whole.length }
}

const decodeEntities = (value: string) => {
  let out = ""
  for (let index = 0; index < value.length; ) {
    const entity = value[index] === "&" ? decodeEntityAt(value, index) : null
    if (entity) {
      out += entity.text
      index += entity.length
    } else {
      out += value[index]
      index++
    }
  }
  return out
}

type Delim = {
  t: "delim"
  ch: "*" | "_" | "~"
  n: number
  canOpen: boolean
  canClose: boolean
}

type MarkName = "strong" | "em" | "strike" | "link"

type InlineItem =
  | { t: "text"; s: string }
  | Delim
  | { t: "code"; s: string }
  | { t: "br" }
  | { t: "atom"; node: Node }
  | { t: "wrap"; mark: Mark; children: InlineItem[] }
  | { t: "bracket"; active: boolean }
  | { t: "tag"; mark: MarkName; raw: string }

const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/
const PUNCTUATION = /[\p{P}\p{S}]/u
const WHITESPACE = /\s/u

const flanking = (before: string, after: string) => {
  const afterSpace = after === "" || WHITESPACE.test(after)
  const beforeSpace = before === "" || WHITESPACE.test(before)
  const afterPunct = PUNCTUATION.test(after)
  const beforePunct = PUNCTUATION.test(before)
  const left = !afterSpace && (!afterPunct || beforeSpace || beforePunct)
  const right = !beforeSpace && (!beforePunct || afterSpace || afterPunct)
  return { left, right, beforePunct, afterPunct }
}

const parseAttributes = (raw: string) => {
  const attrs = new Map<string, string>()
  const pattern = /([a-zA-Z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const match of raw.matchAll(pattern)) {
    const [, name, double, single, bare] = match
    if (name) attrs.set(name.toLowerCase(), decodeEntities(double ?? single ?? bare ?? ""))
  }
  return attrs
}

// Inline scans run at increasing positions, so a search that came back empty (or found a hit
// further on) answers every later search that starts before that hit. Without this, input
// with many unclosed openers rescans to the end once per opener.
const forwardSearch = (find: (from: number) => number) => {
  let searchedFrom = Number.POSITIVE_INFINITY
  let found = -1
  return (from: number) => {
    if (from < searchedFrom || (found !== -1 && from > found)) {
      searchedFrom = from
      found = find(from)
    }
    return found
  }
}

const ATOM_TAG_NAME = /<(bios-activity|bios-mention)\b/iy
const ATOM_ATTRIBUTE = /([a-zA-Z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

type AtomAttrs = { id: string | undefined; kind: string | undefined }

const noAtomAttrs: AtomAttrs = { id: undefined, kind: undefined }

const atomTagParser = (src: string) => {
  const nextGt = forwardSearch((from) => src.indexOf(">", from))
  let lowered: string | null = null
  const closeSearches = new Map<string, (from: number) => number>()
  const closeTagAt = (close: string, from: number) => {
    const text = (lowered ??= src.toLowerCase())
    const search =
      closeSearches.get(close) ?? forwardSearch((start) => text.indexOf(close, start))
    closeSearches.set(close, search)
    return search(from)
  }

  // Tags that share a closing ">" share their attribute text's tail. An attribute scan is a
  // regex walk whose only state is its position, so two scans that land on the same position
  // finish identically: remember what each visited position led to.
  let attrsEnd = -1
  let attrsFrom = new Map<number, AtomAttrs>()
  const attrsBetween = (from: number, to: number) => {
    if (to !== attrsEnd) {
      attrsEnd = to
      attrsFrom = new Map()
    }
    const bounded = src.slice(0, to)
    const pattern = new RegExp(ATOM_ATTRIBUTE)
    pattern.lastIndex = from
    const positions = [from]
    const assignments: { name: string; value: string }[] = []
    let rest = attrsFrom.get(from)
    while (rest === undefined) {
      const match = pattern.exec(bounded)
      if (!match) {
        rest = noAtomAttrs
        break
      }
      const [, rawName = "", double, single, bare] = match
      const name = rawName.toLowerCase()
      assignments.push({
        name,
        value: name === "id" || name === "kind" ? decodeEntities(double ?? single ?? bare ?? "") : "",
      })
      positions.push(pattern.lastIndex)
      rest = attrsFrom.get(pattern.lastIndex)
    }
    let attrs = rest
    attrsFrom.set(positions[positions.length - 1] ?? from, attrs)
    for (let step = assignments.length - 1; step >= 0; step--) {
      const assignment = assignments[step]
      if (assignment?.name === "id" && attrs.id === undefined) {
        attrs = { ...attrs, id: assignment.value }
      } else if (assignment?.name === "kind" && attrs.kind === undefined) {
        attrs = { ...attrs, kind: assignment.value }
      }
      attrsFrom.set(positions[step] ?? from, attrs)
    }
    return attrs
  }

  return (index: number) => {
    ATOM_TAG_NAME.lastIndex = index
    const head = ATOM_TAG_NAME.exec(src)
    if (!head) return null
    const name = (head[1] ?? "").toLowerCase()
    const nameEnd = index + head[0].length
    const gt = nextGt(nameEnd)
    if (gt === -1) return null
    const selfClosing = gt - 1 >= nameEnd && src[gt - 1] === "/"
    let length = gt + 1 - index
    if (!selfClosing) {
      const close = `</${name}>`
      const end = closeTagAt(close, index + length)
      if (end === -1) return null
      length = end + close.length - index
    }
    const attrs = attrsBetween(nameEnd, selfClosing ? gt - 1 : gt)
    const id = attrs.id
    if (!id) return null
    if (name === "bios-activity") {
      return { node: coreNodes.activity.create({ activityId: id }), length }
    }
    const kind = attrs.kind ?? "document"
    if (kind !== "document" && kind !== "activity") return null
    return {
      node: coreNodes.mention.create({ targetKind: kind, targetId: id }),
      length,
    }
  }
}

const CODE_ELEMENT_OPEN = /<code>/iy
const CODE_ELEMENT_CLOSE = /<\/code>/gi

const codeElementParser = (src: string) => {
  const nextClose = forwardSearch((from) => {
    CODE_ELEMENT_CLOSE.lastIndex = from
    return CODE_ELEMENT_CLOSE.exec(src)?.index ?? -1
  })
  return (index: number) => {
    CODE_ELEMENT_OPEN.lastIndex = index
    if (!CODE_ELEMENT_OPEN.test(src)) return null
    const contentStart = index + "<code>".length
    const end = nextClose(contentStart)
    if (end === -1) return null
    return {
      content: src.slice(contentStart, end),
      length: end + "</code>".length - index,
    }
  }
}

const MARK_TAGS: Record<string, MarkName> = {
  strong: "strong",
  b: "strong",
  em: "em",
  i: "em",
  s: "strike",
  del: "strike",
  strike: "strike",
}

const nextWhere = (length: number, matches: (index: number) => boolean) => {
  const next = new Int32Array(length + 1)
  next[length] = length
  for (let index = length - 1; index >= 0; index--) {
    next[index] = matches(index) ? index : (next[index + 1] ?? length)
  }
  return next
}

const isLinkBlank = (char: string | undefined) => char === " " || char === "\t" || char === "\n"

// A link tail that never closes would otherwise be rescanned to the end of the paragraph by
// every "]" before it. Each lookup is a table built once per paragraph, on first use.
// Escapes pair up from the start of each backslash run; a tail's href never starts right
// after a backslash, so that pairing is the one its own scan would see.
const linkTailParser = (src: string) => {
  const length = src.length
  let escaped: Uint8Array | null = null
  const escapedChars = () => {
    if (escaped) return escaped
    const flags = new Uint8Array(length + 1)
    for (let index = 0; index < length; index++) {
      if (
        src[index] === "\\" &&
        flags[index] === 0 &&
        ASCII_PUNCTUATION.test(src[index + 1] ?? "")
      ) {
        flags[index + 1] = 1
      }
    }
    escaped = flags
    return flags
  }
  const isBare = (index: number, char: string) =>
    src[index] === char && escapedChars()[index] === 0

  const tables = new Map<string, Int32Array>()
  const table = (name: string, build: () => Int32Array) => {
    const built = tables.get(name) ?? build()
    tables.set(name, built)
    return built
  }
  const at = (name: string, build: () => Int32Array, index: number) =>
    table(name, build)[index] ?? length

  const skipBlank = (index: number) =>
    at("blank", () => nextWhere(length, (i) => !isLinkBlank(src[i])), index)
  const nextOf = (char: string, index: number) =>
    at(`char:${char}`, () => nextWhere(length, (i) => src[i] === char), index)
  const angleHrefEnd = (index: number) =>
    at(
      "angle",
      () => nextWhere(length, (i) => src[i] === "\n" || isBare(i, ">")),
      index
    )
  const whitespace = (index: number) =>
    at("space", () => nextWhere(length, (i) => /\s/.test(src[i] ?? "")), index)
  // The first bare ")" back at the depth the href started at.
  const closingParen = (index: number) =>
    at(
      "paren",
      () => {
        const depth = new Int32Array(length + 1)
        for (let i = 0; i < length; i++) {
          const step = isBare(i, "(") ? 1 : isBare(i, ")") ? -1 : 0
          depth[i + 1] = (depth[i] ?? 0) + step
        }
        const nearest = new Map<number, number>()
        const next = new Int32Array(length + 1)
        next[length] = length
        for (let i = length - 1; i >= 0; i--) {
          const level = depth[i] ?? 0
          if (isBare(i, ")")) nearest.set(level, i)
          next[i] = nearest.get(level) ?? length
        }
        return next
      },
      index
    )

  // Escapes and entities are read in one pass, so an escaped "&" stays literal.
  const unescape = (from: number, to: number) => {
    let out = ""
    for (let index = from; index < to; ) {
      if (src[index] === "\\" && ASCII_PUNCTUATION.test(src[index + 1] ?? "")) {
        out += src[index + 1]
        index += 2
        continue
      }
      const entity = src[index] === "&" ? decodeEntityAt(src, index) : null
      if (entity && index + entity.length <= to) {
        out += entity.text
        index += entity.length
        continue
      }
      out += src[index]
      index++
    }
    return out
  }

  return (start: number) => {
    if (src[start] !== "(") return null
    const afterParen = skipBlank(start + 1)
    const angled = src[afterParen] === "<"
    const hrefFrom = angled ? afterParen + 1 : afterParen
    const hrefTo = angled
      ? angleHrefEnd(hrefFrom)
      : Math.min(whitespace(hrefFrom), closingParen(hrefFrom))
    if (angled && src[hrefTo] !== ">") return null
    let index = skipBlank(angled ? hrefTo + 1 : hrefTo)
    const quote = src[index]
    if (quote === '"' || quote === "'" || quote === "(") {
      const end = nextOf(quote === "(" ? ")" : quote, index + 1)
      if (end >= length) return null
      index = skipBlank(end + 1)
    }
    if (src[index] !== ")") return null
    return { href: unescape(hrefFrom, hrefTo), end: index + 1 }
  }
}

const isDelim = (item: InlineItem | undefined): item is Delim =>
  item?.t === "delim"

const delimMark = (ch: Delim["ch"], strong: boolean) => {
  if (ch === "~") return coreMarks.strike.create()
  return strong ? coreMarks.strong.create() : coreMarks.em.create()
}

const canPair = (
  opener: Pick<Delim, "n" | "canClose">,
  closer: Pick<Delim, "ch" | "n" | "canOpen">
) => {
  if (closer.ch === "~") return opener.n === closer.n && opener.n <= 2
  return !(
    (opener.canClose || closer.canOpen) &&
    (opener.n + closer.n) % 3 === 0 &&
    !(opener.n % 3 === 0 && closer.n % 3 === 0)
  )
}

// Whether an opener can pair with a closer depends only on its character, whether it can also
// close, and its run length (exactly for "~", modulo 3 otherwise).
type OpenerShape = { ch: Delim["ch"]; canClose: boolean; n: number }

const openerShapes: readonly OpenerShape[] = [
  ...(["*", "_"] as const).flatMap((ch) =>
    [false, true].flatMap((canClose) => [0, 1, 2].map((n) => ({ ch, canClose, n })))
  ),
  { ch: "~", canClose: false, n: 1 },
  { ch: "~", canClose: false, n: 2 },
]

const openerShapeOf = (delim: Delim) =>
  openerShapes.findIndex((shape) =>
    delim.ch === "~"
      ? shape.ch === "~" && shape.n === delim.n
      : shape.ch === delim.ch && shape.canClose === delim.canClose && shape.n === delim.n % 3
  )

const asText = (item: InlineItem): InlineItem => {
  if (isDelim(item)) return { t: "text", s: item.ch.repeat(item.n) }
  if (item.t === "bracket") return { t: "text", s: "[" }
  if (item.t === "tag") return { t: "text", s: item.raw }
  return item
}

// CommonMark's "process emphasis", run over one bracket-free slice. Items are moved into `out`
// as they are passed, and each open delimiter is filed by shape, so finding a closer's opener
// takes a look at the top of a handful of stacks rather than a walk back over every item.
const processEmphasis = (items: readonly InlineItem[]) => {
  const out: InlineItem[] = []
  const openers = openerShapes.map((): number[] => [])
  const fileOpener = (delim: Delim) => {
    const shape = openerShapeOf(delim)
    if (shape !== -1) openers[shape]?.push(out.length - 1)
  }
  const nearestOpener = (closer: Delim) => {
    let nearest = -1
    openerShapes.forEach((shape, index) => {
      if (shape.ch !== closer.ch || !canPair(shape, closer)) return
      const top = openers[index]?.at(-1) ?? -1
      if (top > nearest) nearest = top
    })
    return nearest
  }
  for (const item of items) {
    if (!isDelim(item)) {
      out.push(item)
      continue
    }
    const closer = item
    while (closer.canClose && closer.n > 0) {
      const openerIndex = nearestOpener(closer)
      const opener = out[openerIndex]
      if (!isDelim(opener)) break
      const used =
        closer.ch === "~" ? opener.n : opener.n >= 2 && closer.n >= 2 ? 2 : 1
      const inner = out.splice(openerIndex + 1)
      for (const stack of openers) {
        while ((stack.at(-1) ?? -1) >= openerIndex) stack.pop()
      }
      opener.n -= used
      closer.n -= used
      if (opener.n > 0) fileOpener(opener)
      else out.pop()
      out.push({
        t: "wrap",
        mark: delimMark(closer.ch, used === 2),
        children: inner.map((child) =>
          isDelim(child) ? { t: "text", s: child.ch.repeat(child.n) } : child
        ),
      })
    }
    if (closer.n === 0) continue
    if (closer.canClose && !closer.canOpen) {
      out.push({ t: "text", s: closer.ch.repeat(closer.n) })
      continue
    }
    out.push(closer)
    if (closer.canOpen) fileOpener(closer)
  }
  return out.map(asText)
}

const isSpaceOrTab = (char: string | undefined) => char === " " || char === "\t"

const trailingSpaceStart = (value: string) => {
  let end = value.length
  while (end > 0 && isSpaceOrTab(value[end - 1])) end--
  return end
}

const backtickRunsByLength = (src: string) => {
  const runs = new Map<number, number[]>()
  for (let index = 0; index < src.length; ) {
    if (src[index] !== "`") {
      index++
      continue
    }
    const start = index
    while (src[index] === "`") index++
    const starts = runs.get(index - start) ?? []
    starts.push(start)
    runs.set(index - start, starts)
  }
  return runs
}

const firstAtOrAfter = (sorted: readonly number[], min: number) => {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((sorted[middle] ?? min) < min) low = middle + 1
    else high = middle
  }
  return sorted[low] ?? -1
}

const tokenizeInline = (src: string) => {
  const items: InlineItem[] = []
  let text = ""
  const flush = () => {
    if (text) items.push({ t: "text", s: text })
    text = ""
  }
  // Items only ever change at the end of the list, so these indexes stay put until cut off.
  const bracketsAt: number[] = []
  const tagsAt: Record<MarkName, number[]> = { strong: [], em: [], strike: [], link: [] }
  const cut = (from: number) => {
    const taken = items.splice(from)
    for (const stack of [bracketsAt, ...Object.values(tagsAt)]) {
      while ((stack.at(-1) ?? -1) >= from) stack.pop()
    }
    return taken
  }
  const parseLinkTail = linkTailParser(src)
  const parseAtomTag = atomTagParser(src)
  const parseCodeElement = codeElementParser(src)
  let backtickRuns: Map<number, number[]> | null = null
  const closingBacktickRun = (length: number, from: number) => {
    backtickRuns ??= backtickRunsByLength(src)
    return firstAtOrAfter(backtickRuns.get(length) ?? [], from)
  }

  const closeBracket = (index: number) => {
    const bracketIndex = bracketsAt.at(-1) ?? -1
    const bracket = items[bracketIndex]
    if (bracketIndex === -1 || bracket?.t !== "bracket") return null
    const tail = bracket.active ? parseLinkTail(index + 1) : null
    if (!tail) {
      items[bracketIndex] = { t: "text", s: "[" }
      bracketsAt.pop()
      return null
    }
    const children = processEmphasis(cut(bracketIndex + 1))
    cut(bracketIndex)
    const href = tail.href.trim()
    if (href && isSafeHref(href)) {
      items.push({ t: "wrap", mark: coreMarks.link.create({ href }), children })
      // Brackets go inactive together, so the active ones are always the top of the stack.
      for (let i = bracketsAt.length - 1; i >= 0; i--) {
        const open = items[bracketsAt[i] ?? -1]
        if (open?.t !== "bracket" || !open.active) break
        open.active = false
      }
    } else {
      items.push(...children)
    }
    return tail.end
  }
  const closeTag = (mark: MarkName) => {
    const tagIndex = tagsAt[mark].at(-1) ?? -1
    if (tagIndex === -1) return false
    const children = processEmphasis(cut(tagIndex + 1))
    cut(tagIndex)
    items.push({ t: "wrap", mark: coreMarks[mark].create(), children })
    return true
  }

  let index = 0
  while (index < src.length) {
    const char = src[index] ?? ""
    if (char === "\\") {
      const next = src[index + 1] ?? ""
      if (next === "\n") {
        flush()
        items.push({ t: "br" })
        index += 2
        while (src[index] === " " || src[index] === "\t") index++
        continue
      }
      if (ASCII_PUNCTUATION.test(next)) {
        text += next
        index += 2
        continue
      }
      text += char
      index++
      continue
    }
    if (char === "\n") {
      text = text.slice(0, trailingSpaceStart(text))
      flush()
      text = " "
      index++
      while (src[index] === " " || src[index] === "\t") index++
      continue
    }
    if (char === "&") {
      const entity = decodeEntityAt(src, index)
      if (entity) {
        text += entity.text
        index += entity.length
        continue
      }
    }
    if (char === "`") {
      const run = /^`+/.exec(src.slice(index))?.[0] ?? "`"
      const end = closingBacktickRun(run.length, index + run.length)
      if (end === -1) {
        text += run
        index += run.length
        continue
      }
      let content = src.slice(index + run.length, end).replaceAll("\n", " ")
      if (/^ .* $/s.test(content) && content.trim() !== "") {
        content = content.slice(1, -1)
      }
      flush()
      items.push({ t: "code", s: content })
      index = end + run.length
      continue
    }
    if (char === "*" || char === "_" || char === "~") {
      const run = new RegExp(`^\\${char}+`).exec(src.slice(index))?.[0] ?? char
      const before = index > 0 ? src.slice(0, index).slice(-1) : ""
      const after = src[index + run.length] ?? ""
      const { left, right, beforePunct, afterPunct } = flanking(before, after)
      flush()
      if (char === "~" && run.length > 2) {
        text += run
      } else {
        items.push({
          t: "delim",
          ch: char,
          n: run.length,
          canOpen: char === "_" ? left && (!right || beforePunct) : left,
          canClose: char === "_" ? right && (!left || afterPunct) : right,
        })
      }
      index += run.length
      continue
    }
    if (char === "[") {
      flush()
      bracketsAt.push(items.length)
      items.push({ t: "bracket", active: true })
      index++
      continue
    }
    if (char === "]") {
      flush()
      const end = closeBracket(index)
      if (end === null) {
        text += "]"
        index++
      } else {
        index = end
      }
      continue
    }
    if (char === "<") {
      const rest = src.slice(index)
      const atom = parseAtomTag(index)
      if (atom) {
        flush()
        items.push({ t: "atom", node: atom.node })
        index += atom.length
        continue
      }
      const br = /^<br\s*\/?>/i.exec(rest)
      if (br) {
        flush()
        items.push({ t: "br" })
        index += br[0].length
        continue
      }
      const code = parseCodeElement(index)
      if (code) {
        flush()
        items.push({ t: "code", s: decodeEntities(code.content) })
        index += code.length
        continue
      }
      const tag = /^<(\/?)([a-z]+)>/i.exec(rest)
      const mark = tag ? MARK_TAGS[(tag[2] ?? "").toLowerCase()] : undefined
      if (tag && mark) {
        flush()
        if (tag[1]) {
          if (!closeTag(mark)) text += tag[0]
        } else {
          tagsAt[mark].push(items.length)
          items.push({ t: "tag", mark, raw: tag[0] })
        }
        index += tag[0].length
        continue
      }
      const autolink = /^<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/i.exec(rest)
      if (autolink) {
        const href = autolink[1] ?? ""
        flush()
        if (isSafeHref(href)) {
          items.push({
            t: "wrap",
            mark: coreMarks.link.create({ href }),
            children: [{ t: "text", s: href }],
          })
        } else {
          items.push({ t: "text", s: href })
        }
        index += autolink[0].length
        continue
      }
    }
    text += char
    index++
  }
  flush()
  return processEmphasis(items)
}

const flattenInline = (
  items: readonly InlineItem[],
  marks: readonly Mark[],
  out: Node[]
) => {
  for (const item of items) {
    switch (item.t) {
      case "text":
        if (item.s) out.push(coreSchema.text(item.s, marks))
        break
      case "code":
        if (item.s) {
          out.push(
            coreSchema.text(item.s, coreMarks.code.create().addToSet(marks))
          )
        }
        break
      case "br":
        out.push(coreNodes.hard_break.create(null, null, marks))
        break
      case "atom":
        out.push(item.node)
        break
      case "wrap":
        flattenInline(item.children, item.mark.addToSet(marks), out)
        break
      case "delim":
        out.push(coreSchema.text(item.ch.repeat(item.n), marks))
        break
      case "bracket":
        out.push(coreSchema.text("[", marks))
        break
      case "tag":
        break
    }
  }
  return out
}

const parseInline = (src: string) => flattenInline(tokenizeInline(src), [], [])

type BuildContext = {
  existingDrawings: ReadonlyMap<string, string | null>
}

const isBlank = (line: string) => /^[ \t]*$/.test(line)

const indentOf = (line: string) => /^ */.exec(line)?.[0].length ?? 0

const trimSpacesAndTabs = (line: string) => {
  let start = 0
  while (start < line.length && isSpaceOrTab(line[start])) start++
  return line.slice(start, Math.max(start, trailingSpaceStart(line)))
}

// Hand-written because the equivalent regex backtracks over every space in a long line:
// /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const parseHeading = (line: string) => {
  let index = 0
  while (index < 3 && line[index] === " ") index++
  const hashesStart = index
  while (line[index] === "#") index++
  const level = index - hashesStart
  if (level < 1 || level > 6) return null
  const end = trailingSpaceStart(line)
  if (end <= index) return { level, text: "" }
  if (!isSpaceOrTab(line[index])) return null
  while (isSpaceOrTab(line[index])) index++
  const text = line.slice(index, end)
  if (/[\n\r\u2028\u2029]/.test(text)) return null
  return { level, text }
}

// Same as text.replace(/(?:^|[ \t]+)#+[ \t]*$/, "") on text with no space at either end.
const withoutClosingHashes = (text: string) => {
  let hashes = text.length
  while (hashes > 0 && text[hashes - 1] === "#") hashes--
  if (hashes === text.length) return text
  if (hashes === 0) return ""
  if (!isSpaceOrTab(text[hashes - 1])) return text
  return text.slice(0, trailingSpaceStart(text.slice(0, hashes)))
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const BLOCKQUOTE = /^ {0,3}>/
const DRAWING = /^ {0,3}<bios-drawing\b([^>]*?)\/?>(?:\s*<\/bios-drawing>)?\s*$/i
const IMAGE = /^ {0,3}<bios-image\b([^>]*?)\/?>(?:\s*<\/bios-image>)?\s*$/i
const FILE = /^ {0,3}<bios-file\b([^>]*?)\/?>(?:\s*<\/bios-file>)?\s*$/i
const DETAILS_OPEN = /^ {0,3}<details\b([^>]*)>(.*)$/i
const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/i
const SUMMARY = /^\s*<summary>(.*)<\/summary>\s*$/i
// Wider than CommonMark's nine digits, so a list the editor numbers from a large start reads
// back as a list.
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,15}[.)])([ \t]+|$)/
const EMPTY_PARAGRAPH_LINE = /^ {0,3}<p>\s*<\/p>\s*$/i

// Backslash escapes and entities in one pass, as in link destinations.
const decodeInfo = (info: string) => {
  let out = ""
  for (let index = 0; index < info.length; ) {
    const char = info[index] ?? ""
    if (char === "\\" && ASCII_PUNCTUATION.test(info[index + 1] ?? "")) {
      out += info[index + 1]
      index += 2
      continue
    }
    const entity = char === "&" ? decodeEntityAt(info, index) : null
    if (entity) {
      out += entity.text
      index += entity.length
      continue
    }
    out += char
    index++
  }
  return out
}

const fenceInfo = (line: string) => {
  const match = FENCE_OPEN.exec(line)
  if (!match) return null
  const fence = match[2] ?? ""
  const info = (match[3] ?? "").trim()
  if (fence.startsWith("`") && info.includes("`")) return null
  return { indent: (match[1] ?? "").length, fence, info }
}

const isFenceClose = (line: string, fence: string) => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  const close = match?.[1] ?? ""
  return close.startsWith(fence[0] ?? "`") && close.length >= fence.length
}

const startsBlock = (line: string) =>
  fenceInfo(line) !== null ||
  parseHeading(line) !== null ||
  THEMATIC_BREAK.test(line) ||
  BLOCKQUOTE.test(line) ||
  DRAWING.test(line) ||
  IMAGE.test(line) ||
  FILE.test(line) ||
  DETAILS_OPEN.test(line) ||
  DETAILS_CLOSE.test(line) ||
  BLOCK_ID_COMMENT.test(line) ||
  EMPTY_PARAGRAPH_LINE.test(line) ||
  LIST_MARKER.test(line)

const withId = (node: Node, id: string | null) =>
  id === null ? node : node.type.create({ ...node.attrs, id }, node.content, node.marks)

const asParagraphs = (blocks: readonly Node[]): Node[] =>
  blocks.flatMap((block) => {
    if (block.type === coreNodes.paragraph) return [block]
    if (block.isTextblock) {
      if (block.type === coreNodes.heading) {
        return [coreNodes.paragraph.create(null, block.content)]
      }
      const lines = block.textContent.split("\n")
      const content: Node[] = []
      lines.forEach((line, index) => {
        if (index > 0) content.push(coreNodes.hard_break.create())
        if (line) content.push(coreSchema.text(line))
      })
      return [coreNodes.paragraph.create(null, content)]
    }
    const children: Node[] = []
    block.forEach((child) => children.push(child))
    return asParagraphs(children)
  })

const MAX_IMAGE_WIDTH = 4096

const imageWidthOf = (value: string | undefined) => {
  if (value === undefined || !/^\d{1,4}$/.test(value)) return null
  const width = Number(value)
  return width > 0 && width <= MAX_IMAGE_WIDTH ? width : null
}

// A quote holds only paragraphs. Blocks that are a thing of their own (images, files,
// drawings, rules) can't be flattened into text, so they split the quote and sit between
// its parts instead of being lost.
const quoteSegments = (blocks: readonly Node[]): (Node | Node[])[] => {
  const segments: (Node | Node[])[] = []
  let run: Node[] = []
  const visit = (block: Node) => {
    if (block.isLeaf) {
      if (run.length > 0) segments.push(run)
      run = []
      segments.push(block)
      return
    }
    if (block.isTextblock) {
      run.push(...asParagraphs([block]))
      return
    }
    block.forEach(visit)
  }
  blocks.forEach(visit)
  if (run.length > 0) segments.push(run)
  return segments
}

// A stretch of a shared line array, optionally led by one line from outside it (the text after
// a <details> tag). Details bodies are views rather than copies, so nesting them doesn't copy
// the rest of the document once per level.
type LineView = {
  source: readonly string[]
  head: string | null
  from: number
  to: number
}

const allLines = (source: readonly string[]): LineView => ({
  source,
  head: null,
  from: 0,
  to: source.length,
})

const viewLength = (view: LineView) => (view.head === null ? 0 : 1) + view.to - view.from

const sourceIndex = (view: LineView, index: number) =>
  view.from + index - (view.head === null ? 0 : 1)

const viewIndex = (view: LineView, source: number) =>
  source - view.from + (view.head === null ? 0 : 1)

const viewLine = (view: LineView, index: number) => {
  if (index < 0 || index >= viewLength(view)) return ""
  if (view.head !== null && index === 0) return view.head
  return view.source[sourceIndex(view, index)] ?? ""
}

type DetailsEnd = { at: number } | { noneBefore: number }

// Nested details bodies would each rescan to their close. A scan already passes every nested
// opener with no fence open, which is exactly how a scan starting after that opener begins,
// so it records where each nested body ends on the way.
const detailsEnds = new WeakMap<readonly string[], Map<number, DetailsEnd>>()

const findDetailsEnd = (source: readonly string[], start: number, to: number) => {
  const known = detailsEnds.get(source) ?? new Map<number, DetailsEnd>()
  detailsEnds.set(source, known)
  const recorded = known.get(start)
  if (recorded && "at" in recorded) return Math.min(recorded.at, to)
  if (recorded && recorded.noneBefore >= to) return to
  const nestedStarts: number[] = []
  let fence: string | null = null
  for (let index = start; index < to; index++) {
    const line = source[index] ?? ""
    if (fence !== null) {
      if (isFenceClose(line, fence)) fence = null
      continue
    }
    const open = fenceInfo(line)
    if (open) {
      fence = open.fence
      continue
    }
    if (DETAILS_OPEN.test(line)) nestedStarts.push(index + 1)
    else if (DETAILS_CLOSE.test(line)) {
      const nested = nestedStarts.pop()
      if (nested === undefined) {
        known.set(start, { at: index })
        return index
      }
      known.set(nested, { at: index })
    }
  }
  for (const nested of [start, ...nestedStarts]) {
    const earlier = known.get(nested)
    if (!earlier || ("noneBefore" in earlier && earlier.noneBefore < to)) {
      known.set(nested, { noneBefore: to })
    }
  }
  return to
}

type ListFamily = { ordered: boolean; char: string; task: boolean }

const TASK_BOX = /^\[([ xX])\](?:[ \t]+|$)/

const listMarkerOf = (line: string) => {
  const match = LIST_MARKER.exec(line)
  if (!match) return null
  const markerIndent = (match[1] ?? "").length
  const marker = match[2] ?? ""
  const spacing = (match[3] ?? "").replaceAll("\t", "    ")
  const rawRest = line.slice(match[0].length)
  const restEmpty = rawRest.trim() === ""
  const gap = restEmpty || spacing.length > 4 ? 1 : spacing.length
  const ordered = /\d/.test(marker)
  const rest = restEmpty
    ? ""
    : spacing.length > 4
      ? " ".repeat(spacing.length - 1) + rawRest
      : rawRest
  const task = !ordered ? TASK_BOX.exec(rest) : null
  return {
    family: {
      ordered,
      char: ordered ? marker.slice(-1) : marker,
      task: task !== null,
    } satisfies ListFamily,
    start: ordered ? Number(marker.slice(0, -1)) : 1,
    contentIndent: markerIndent + marker.length + gap,
    rest: task ? rest.slice(task[0].length) : rest,
    checked: task ? task[1] !== " " : false,
  }
}

const sameFamily = (a: ListFamily, b: ListFamily) =>
  a.ordered === b.ordered && a.char === b.char && a.task === b.task

// Kept out of parseBlockLines so that its stack frame, which nested details multiply, stays small.
const detailsParts = (lines: LineView, index: number, details: RegExpExecArray) => {
  const bodyFrom = sourceIndex(lines, index + 1)
  const bodyTo = findDetailsEnd(lines.source, bodyFrom, lines.to)
  const inner: LineView = {
    source: lines.source,
    head: details[2] ?? "",
    from: bodyFrom,
    to: bodyTo,
  }
  let firstContent = 0
  while (firstContent < viewLength(inner) && isBlank(viewLine(inner, firstContent))) {
    firstContent++
  }
  const summaryMatch =
    firstContent < viewLength(inner) ? SUMMARY.exec(viewLine(inner, firstContent)) : null
  return {
    open: parseAttributes(details[1] ?? "").has("open"),
    next: viewIndex(lines, bodyTo) + 1,
    summary: summaryMatch
      ? coreNodes.paragraph.create(null, parseInline(summaryMatch[1] ?? ""))
      : coreNodes.paragraph.create(),
    // Only blank lines come before the summary, and leading blank lines parse to nothing, so
    // the body can start right after it.
    body: summaryMatch
      ? {
          source: lines.source,
          head: null,
          from: firstContent === 0 ? bodyFrom : sourceIndex(inner, firstContent) + 1,
          to: bodyTo,
        }
      : inner,
  }
}

function parseBlockLines(lines: LineView, context: BuildContext): Node[] {
  const blocks: Node[] = []
  let pendingId: string | null = null
  const push = (node: Node) => {
    blocks.push(withId(node, pendingId))
    pendingId = null
  }
  let index = 0
  while (index < viewLength(lines)) {
    const line = viewLine(lines, index)
    if (isBlank(line)) {
      index++
      continue
    }

    const idComment = BLOCK_ID_COMMENT.exec(line)
    if (idComment) {
      pendingId = idComment[1] ?? null
      index++
      continue
    }

    const fence = fenceInfo(line)
    if (fence) {
      const body: string[] = []
      index++
      while (index < viewLength(lines) && !isFenceClose(viewLine(lines, index), fence.fence)) {
        const bodyLine = viewLine(lines, index)
        const strip = Math.min(fence.indent, indentOf(bodyLine))
        body.push(bodyLine.slice(strip))
        index++
      }
      index++
      const content = body.join("\n")
      const text = content ? [coreSchema.text(content)] : []
      push(
        fence.info === MERMAID_INFO
          ? coreNodes.mermaid.create(null, text)
          : coreNodes.code_block.create({ language: decodeInfo(fence.info) }, text)
      )
      continue
    }

    const heading = parseHeading(line)
    if (heading) {
      push(
        coreNodes.heading.create(
          { level: heading.level },
          parseInline(withoutClosingHashes(heading.text))
        )
      )
      index++
      continue
    }

    if (THEMATIC_BREAK.test(line)) {
      push(coreNodes.horizontal_rule.create())
      index++
      continue
    }

    if (BLOCKQUOTE.test(line)) {
      const inner: string[] = []
      while (index < viewLength(lines) && BLOCKQUOTE.test(viewLine(lines, index))) {
        inner.push(viewLine(lines, index).replace(/^ {0,3}> ?/, ""))
        index++
      }
      const segments = quoteSegments(parseBlockLines(allLines(inner), context))
      if (segments.length === 0) push(coreNodes.blockquote.create(null, [coreNodes.paragraph.create()]))
      for (const segment of segments) {
        push(Array.isArray(segment) ? coreNodes.blockquote.create(null, segment) : segment)
      }
      continue
    }

    const drawing = DRAWING.exec(line)
    if (drawing) {
      const drawingId = parseAttributes(drawing[1] ?? "").get("id") ?? null
      const snapshot =
        drawingId === null ? null : (context.existingDrawings.get(drawingId) ?? null)
      push(coreNodes.drawing.create({ drawingId, snapshot }))
      index++
      continue
    }

    const image = IMAGE.exec(line)
    if (image) {
      const attrs = parseAttributes(image[1] ?? "")
      push(
        coreNodes.image.create({
          fileId: attrs.get("id") || null,
          caption: attrs.get("caption") ?? "",
          displayWidth: imageWidthOf(attrs.get("width")),
        })
      )
      index++
      continue
    }

    const file = FILE.exec(line)
    if (file) {
      const attrs = parseAttributes(file[1] ?? "")
      push(coreNodes.file.create({ fileId: attrs.get("id") || null, caption: attrs.get("caption") ?? "" }))
      index++
      continue
    }

    const details = DETAILS_OPEN.exec(line)
    if (details) {
      const parts = detailsParts(lines, index, details)
      index = parts.next
      push(
        coreNodes.collapsible.create({ open: parts.open }, [
          parts.summary,
          ...parseBlockLines(parts.body, context),
        ])
      )
      continue
    }

    if (EMPTY_PARAGRAPH_LINE.test(line)) {
      push(coreNodes.paragraph.create())
      index++
      continue
    }

    const marker = listMarkerOf(line)
    if (marker) {
      const family = marker.family
      const items: Node[] = []
      while (index < viewLength(lines)) {
        const current = listMarkerOf(viewLine(lines, index))
        if (!current || !sameFamily(current.family, family)) break
        const itemLines = [current.rest]
        index++
        while (index < viewLength(lines)) {
          const next = viewLine(lines, index)
          if (isBlank(next)) {
            // A whitespace-only line keeps what's past the item's indent: inside a code
            // block it is content.
            itemLines.push(indentOf(next) >= current.contentIndent ? next.slice(current.contentIndent) : "")
            index++
            continue
          }
          if (indentOf(next) >= current.contentIndent) {
            itemLines.push(next.slice(current.contentIndent))
            index++
            continue
          }
          break
        }
        while (itemLines.length > 1 && isBlank(itemLines[itemLines.length - 1] ?? "")) {
          itemLines.pop()
        }
        const children = current.rest.trim()
          ? parseBlockLines(allLines(itemLines), context)
          : [coreNodes.paragraph.create(), ...parseBlockLines(allLines(itemLines.slice(1)), context)]
        if (children[0]?.type !== coreNodes.paragraph) {
          children.unshift(coreNodes.paragraph.create())
        }
        items.push(
          family.task
            ? coreNodes.task_item.create({ checked: current.checked }, children)
            : coreNodes.list_item.create(null, children)
        )
      }
      push(
        family.task
          ? coreNodes.task_list.create(null, items)
          : family.ordered
            ? coreNodes.ordered_list.create({ order: marker.start }, items)
            : coreNodes.bullet_list.create(null, items)
      )
      continue
    }

    const paragraph: string[] = [line]
    index++
    while (index < viewLength(lines)) {
      const next = viewLine(lines, index)
      if (isBlank(next) || startsBlock(next)) break
      paragraph.push(next)
      index++
    }
    push(
      coreNodes.paragraph.create(
        null,
        parseInline(
          paragraph.map(trimSpacesAndTabs).join("\n")
        )
      )
    )
  }
  return blocks
}

const expandLeadingTabs = (line: string) =>
  line.replace(/^\t+/, (tabs) => "    ".repeat(tabs.length))

// Leading tabs count as indentation everywhere block parsing measures it, but inside a fenced
// code block they are content, so those lines stay as written.
const splitLines = (markdown: string) => {
  let fence: string | null = null
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((raw) => {
      if (fence !== null) {
        if (isFenceClose(raw, fence)) fence = null
        return raw
      }
      const line = expandLeadingTabs(raw)
      const open = fenceInfo(line)
      if (open) fence = open.fence
      return line
    })
}

const hasIdAttr = (node: Node) => "id" in node.attrs

const fillBlockIds = (node: Node, generate: () => string): Node => {
  if (!hasIdAttr(node)) return node
  const id = node.attrs.id === null ? generate() : null
  if (node.isTextblock || node.isLeaf) return withId(node, id)
  const children = childrenOf(node).map((child) => fillBlockIds(child, generate))
  return node.type.create(
    id === null ? node.attrs : { ...node.attrs, id },
    children,
    node.marks
  )
}

const atLeastOneBlock = (blocks: Node[]) =>
  blocks.length ? blocks : [coreNodes.paragraph.create()]

// Leaves ids it cannot read from the markdown as null for the caller.
const parseMarkdownBlocksWithoutIds = (
  markdown: string,
  options: MarkdownParseOptions = {}
) =>
  atLeastOneBlock(
    parseBlockLines(allLines(splitLines(markdown)), {
      existingDrawings: options.existingDrawings ?? new Map(),
    })
  )

const parseMarkdownToBlocks = (
  markdown: string,
  options: MarkdownParseOptions = {}
) => {
  const generate = options.generateBlockId ?? randomBlockId
  return parseMarkdownBlocksWithoutIds(markdown, options).map((block) =>
    fillBlockIds(block, generate)
  )
}

export {
  bodyBlocksOf,
  childrenOf,
  fillBlockIds,
  parseMarkdownBlocksWithoutIds,
  parseMarkdownToBlocks,
  randomBlockId,
  serializeBlockList,
  serializeBodyToMarkdown,
  serializeYDocToMarkdown,
}
export type { MarkdownParseOptions, MarkdownSerializeOptions, MentionTargetKind }

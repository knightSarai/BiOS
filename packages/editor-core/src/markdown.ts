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

// Serialization

const escapeAttr = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")

const escapeHtmlText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "&#10;")

const ENTITY_LIKE = /&(?=#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi

const escapeText = (value: string) =>
  value
    .replace(/[\\*_~`[\]<>]/g, (char) => `\\${char}`)
    .replace(ENTITY_LIKE, "\\&")
    .replaceAll("\n", "&#10;")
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

const linkDestination = (href: string) =>
  /[\s()<>]/.test(href)
    ? `<${href.replace(/[<>\\]/g, (char) => `\\${char}`)}>`
    : href.replace(/\\/g, "\\\\")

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
    const marks = child.isText ? child.marks : []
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
        out +=
          mode === "markdown"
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
      ? `${marker} ${serializeInline(first, options)}`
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
      return fencedCode(node.attrs.language as string, node.textContent)
    case "mermaid":
      return fencedCode("mermaid", node.textContent)
    case "horizontal_rule":
      return "---"
    case "drawing": {
      const drawingId = node.attrs.drawingId as string | null
      return drawingId === null
        ? "<bios-drawing />"
        : `<bios-drawing id="${escapeAttr(drawingId)}" />`
    }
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

// Inline parsing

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

const ATOM_TAG = /^<(bios-activity|bios-mention)\b([^>]*?)(\/?)>/i

const parseAtomTag = (src: string, index: number) => {
  const match = ATOM_TAG.exec(src.slice(index))
  if (!match) return null
  const [whole, rawName, rawAttrs, selfClosing] = match
  const name = (rawName ?? "").toLowerCase()
  const attrs = parseAttributes(rawAttrs ?? "")
  let length = whole.length
  if (!selfClosing) {
    const close = `</${name}>`
    const end = src.toLowerCase().indexOf(close, index + length)
    if (end === -1) return null
    length = end + close.length - index
  }
  const id = attrs.get("id")
  if (!id) return null
  if (name === "bios-activity") {
    return { node: coreNodes.activity.create({ activityId: id }), length }
  }
  const kind = attrs.get("kind") ?? "document"
  if (kind !== "document" && kind !== "activity") return null
  return {
    node: coreNodes.mention.create({ targetKind: kind, targetId: id }),
    length,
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

const parseLinkTail = (src: string, start: number) => {
  if (src[start] !== "(") return null
  let index = start + 1
  while (index < src.length && /[ \t\n]/.test(src[index] ?? "")) index++
  let href = ""
  if (src[index] === "<") {
    index++
    while (index < src.length && src[index] !== ">") {
      if (src[index] === "\n") return null
      if (src[index] === "\\" && ASCII_PUNCTUATION.test(src[index + 1] ?? "")) {
        href += src[index + 1]
        index += 2
        continue
      }
      href += src[index]
      index++
    }
    if (src[index] !== ">") return null
    index++
  } else {
    let depth = 0
    while (index < src.length) {
      const char = src[index] ?? ""
      if (/\s/.test(char)) break
      if (char === "\\" && ASCII_PUNCTUATION.test(src[index + 1] ?? "")) {
        href += src[index + 1]
        index += 2
        continue
      }
      if (char === "(") depth++
      if (char === ")") {
        if (depth === 0) break
        depth--
      }
      href += char
      index++
    }
  }
  while (index < src.length && /[ \t\n]/.test(src[index] ?? "")) index++
  const quote = src[index]
  if (quote === '"' || quote === "'" || quote === "(") {
    const closer = quote === "(" ? ")" : quote
    const end = src.indexOf(closer, index + 1)
    if (end === -1) return null
    index = end + 1
    while (index < src.length && /[ \t\n]/.test(src[index] ?? "")) index++
  }
  if (src[index] !== ")") return null
  return { href: decodeEntities(href), end: index + 1 }
}

const isDelim = (item: InlineItem | undefined): item is Delim =>
  item?.t === "delim"

const delimMark = (ch: Delim["ch"], strong: boolean) => {
  if (ch === "~") return coreMarks.strike.create()
  return strong ? coreMarks.strong.create() : coreMarks.em.create()
}

// CommonMark's "process emphasis", run over one bracket-free slice.
const processEmphasis = (items: InlineItem[]) => {
  for (let closerIndex = 0; closerIndex < items.length; closerIndex++) {
    const closer = items[closerIndex]
    if (!isDelim(closer) || !closer.canClose) continue
    let matched = false
    for (let openerIndex = closerIndex - 1; openerIndex >= 0; openerIndex--) {
      const opener = items[openerIndex]
      if (!isDelim(opener) || opener.ch !== closer.ch || !opener.canOpen) continue
      if (closer.ch === "~") {
        if (opener.n !== closer.n || opener.n > 2) continue
      } else if (
        (opener.canClose || closer.canOpen) &&
        (opener.n + closer.n) % 3 === 0 &&
        !(opener.n % 3 === 0 && closer.n % 3 === 0)
      ) {
        continue
      }
      const used =
        closer.ch === "~" ? opener.n : opener.n >= 2 && closer.n >= 2 ? 2 : 1
      const inner = items.slice(openerIndex + 1, closerIndex)
      const wrap: InlineItem = {
        t: "wrap",
        mark: delimMark(closer.ch, used === 2),
        children: inner.map((item) =>
          isDelim(item) ? { t: "text", s: item.ch.repeat(item.n) } : item
        ),
      }
      opener.n -= used
      closer.n -= used
      const replacement: InlineItem[] = []
      if (opener.n > 0) replacement.push(opener)
      replacement.push(wrap)
      if (closer.n > 0) replacement.push(closer)
      items.splice(openerIndex, closerIndex - openerIndex + 1, ...replacement)
      closerIndex = openerIndex + replacement.length - (closer.n > 0 ? 2 : 1)
      matched = true
      break
    }
    if (!matched && !closer.canOpen) {
      items[closerIndex] = { t: "text", s: closer.ch.repeat(closer.n) }
    }
  }
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (isDelim(item)) items[index] = { t: "text", s: item.ch.repeat(item.n) }
    else if (item?.t === "bracket") items[index] = { t: "text", s: "[" }
    else if (item?.t === "tag") items[index] = { t: "text", s: item.raw }
  }
  return items
}

const tokenizeInline = (src: string) => {
  const items: InlineItem[] = []
  let text = ""
  const flush = () => {
    if (text) items.push({ t: "text", s: text })
    text = ""
  }
  const closeBracket = (index: number) => {
    let bracketIndex = -1
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.t === "bracket") {
        bracketIndex = i
        break
      }
    }
    const bracket = items[bracketIndex]
    if (bracketIndex === -1 || bracket?.t !== "bracket") return null
    const tail = bracket.active ? parseLinkTail(src, index + 1) : null
    if (!tail) {
      items[bracketIndex] = { t: "text", s: "[" }
      return null
    }
    const children = processEmphasis(items.splice(bracketIndex + 1))
    items.pop()
    const href = tail.href.trim()
    if (href && isSafeHref(href)) {
      items.push({ t: "wrap", mark: coreMarks.link.create({ href }), children })
      for (const item of items) if (item.t === "bracket") item.active = false
    } else {
      items.push(...children)
    }
    return tail.end
  }
  const closeTag = (mark: MarkName) => {
    let tagIndex = -1
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      if (item?.t === "tag" && item.mark === mark) {
        tagIndex = i
        break
      }
    }
    if (tagIndex === -1) return false
    const children = processEmphasis(items.splice(tagIndex + 1))
    items.pop()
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
      text = text.replace(/[ \t]+$/, "")
      text += " "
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
      let search = index + run.length
      let end = -1
      while (search < src.length) {
        const found = src.indexOf(run, search)
        if (found === -1) break
        const after = /^`+/.exec(src.slice(found))?.[0] ?? ""
        if (after.length === run.length) {
          end = found
          break
        }
        search = found + after.length
      }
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
      const atom = parseAtomTag(src, index)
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
      const code = /^<code>([\s\S]*?)<\/code>/i.exec(rest)
      if (code) {
        flush()
        items.push({ t: "code", s: decodeEntities(code[1] ?? "") })
        index += code[0].length
        continue
      }
      const tag = /^<(\/?)([a-z]+)>/i.exec(rest)
      const mark = tag ? MARK_TAGS[(tag[2] ?? "").toLowerCase()] : undefined
      if (tag && mark) {
        flush()
        if (tag[1]) {
          if (!closeTag(mark)) text += tag[0]
        } else {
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
        out.push(coreNodes.hard_break.create())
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

// Block parsing

type BuildContext = {
  existingDrawings: ReadonlyMap<string, string | null>
}

const isBlank = (line: string) => /^[ \t]*$/.test(line)

const indentOf = (line: string) => /^ */.exec(line)?.[0].length ?? 0

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const BLOCKQUOTE = /^ {0,3}>/
const DRAWING = /^ {0,3}<bios-drawing\b([^>]*?)\/?>(?:\s*<\/bios-drawing>)?\s*$/i
const DETAILS_OPEN = /^ {0,3}<details\b([^>]*)>(.*)$/i
const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/i
const SUMMARY = /^\s*<summary>(.*)<\/summary>\s*$/i
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/
const EMPTY_PARAGRAPH_LINE = /^ {0,3}<p>\s*<\/p>\s*$/i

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
  HEADING.test(line) ||
  THEMATIC_BREAK.test(line) ||
  BLOCKQUOTE.test(line) ||
  DRAWING.test(line) ||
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

const findDetailsEnd = (lines: readonly string[], start: number) => {
  let depth = 0
  let fence: string | null = null
  for (let index = start; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (fence !== null) {
      if (isFenceClose(line, fence)) fence = null
      continue
    }
    const open = fenceInfo(line)
    if (open) {
      fence = open.fence
      continue
    }
    if (DETAILS_OPEN.test(line)) depth++
    else if (DETAILS_CLOSE.test(line)) {
      if (depth === 0) return index
      depth--
    }
  }
  return lines.length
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

function parseBlockLines(
  lines: readonly string[],
  context: BuildContext
): Node[] {
  const blocks: Node[] = []
  let pendingId: string | null = null
  const push = (node: Node) => {
    blocks.push(withId(node, pendingId))
    pendingId = null
  }
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ""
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
      while (index < lines.length && !isFenceClose(lines[index] ?? "", fence.fence)) {
        const bodyLine = lines[index] ?? ""
        const strip = Math.min(fence.indent, indentOf(bodyLine))
        body.push(bodyLine.slice(strip))
        index++
      }
      index++
      const content = body.join("\n")
      const text = content ? [coreSchema.text(content)] : []
      const rawInfo = fence.info.replace(/\\([!-/:-@[-`{-~])/g, "$1")
      push(
        rawInfo === "mermaid"
          ? coreNodes.mermaid.create(null, text)
          : coreNodes.code_block.create({ language: decodeEntities(rawInfo) }, text)
      )
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      const raw = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "")
      push(
        coreNodes.heading.create(
          { level: (heading[1] ?? "#").length },
          parseInline(raw)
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
      while (index < lines.length && BLOCKQUOTE.test(lines[index] ?? "")) {
        inner.push((lines[index] ?? "").replace(/^ {0,3}> ?/, ""))
        index++
      }
      const paragraphs = asParagraphs(parseBlockLines(inner, context))
      push(
        coreNodes.blockquote.create(
          null,
          paragraphs.length ? paragraphs : [coreNodes.paragraph.create()]
        )
      )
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

    const details = DETAILS_OPEN.exec(line)
    if (details) {
      const open = parseAttributes(details[1] ?? "").has("open")
      const end = findDetailsEnd(lines, index + 1)
      const inner = [details[2] ?? "", ...lines.slice(index + 1, end)]
      index = end + 1
      let summary: Node = coreNodes.paragraph.create()
      const firstContent = inner.findIndex((innerLine) => !isBlank(innerLine))
      const summaryMatch =
        firstContent === -1 ? null : SUMMARY.exec(inner[firstContent] ?? "")
      if (summaryMatch) {
        summary = coreNodes.paragraph.create(null, parseInline(summaryMatch[1] ?? ""))
        inner.splice(firstContent, 1)
      }
      push(
        coreNodes.collapsible.create({ open }, [
          summary,
          ...parseBlockLines(inner, context),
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
      while (index < lines.length) {
        const current = listMarkerOf(lines[index] ?? "")
        if (!current || !sameFamily(current.family, family)) break
        const itemLines = [current.rest]
        index++
        while (index < lines.length) {
          const next = lines[index] ?? ""
          if (isBlank(next)) {
            itemLines.push("")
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
          ? parseBlockLines(itemLines, context)
          : [coreNodes.paragraph.create(), ...parseBlockLines(itemLines.slice(1), context)]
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
    while (index < lines.length) {
      const next = lines[index] ?? ""
      if (isBlank(next) || startsBlock(next)) break
      paragraph.push(next)
      index++
    }
    push(
      coreNodes.paragraph.create(
        null,
        parseInline(
          paragraph.map((part) => part.replace(/^[ \t]+|[ \t]+$/g, "")).join("\n")
        )
      )
    )
  }
  return blocks
}

const splitLines = (markdown: string) =>
  markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^\t+/, (tabs) => "    ".repeat(tabs.length)))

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
    parseBlockLines(splitLines(markdown), {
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

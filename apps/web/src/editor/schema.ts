import { coreMarkSpecs, coreNodeSpecs } from "@knight-os/editor-core"
import {
  Schema,
  type DOMOutputSpec,
  type MarkSpec,
  type Node,
  type NodeSpec,
} from "prosemirror-model"
import { isSafeHref } from "./links"

const idFromDom = (dom: HTMLElement | string) =>
  typeof dom === "string" ? {} : { id: dom.getAttribute("data-block-id") }

const textBlock = "my-1 min-h-6 leading-6"

const blockIdOf = (node: Node) => node.attrs.id as string | null

const isMermaidPre = (dom: HTMLElement) =>
  dom.hasAttribute("data-mermaid") ||
  dom.getAttribute("lang") === "mermaid" ||
  dom.querySelector(":scope > code.language-mermaid") !== null

const schema = new Schema({
  nodes: {
    doc: coreNodeSpecs.doc,
    title: {
      ...coreNodeSpecs.title,
      parseDOM: [{ tag: "h1[data-title]" }],
      toDOM: () => [
        "h1",
        {
          "data-title": "",
          dir: "auto",
          class: "mb-4 text-3xl leading-10 font-semibold tracking-tight",
        },
        0,
      ],
    },
    paragraph: {
      ...coreNodeSpecs.paragraph,
      parseDOM: [{ tag: "p", getAttrs: idFromDom }],
      toDOM: (node) => [
        "p",
        { "data-block-id": blockIdOf(node), dir: "auto", class: textBlock },
        0,
      ],
    },
    heading: {
      ...coreNodeSpecs.heading,
      parseDOM: [1, 2, 3].map((level) => ({
        tag: `h${level}`,
        getAttrs: (dom: HTMLElement | string) => ({ ...idFromDom(dom), level }),
      })),
      toDOM: (node) => [
        `h${node.attrs.level}`,
        {
          "data-block-id": blockIdOf(node),
          dir: "auto",
          class: headingClass(node),
        },
        0,
      ],
    },
    blockquote: {
      ...coreNodeSpecs.blockquote,
      parseDOM: [{ tag: "blockquote", getAttrs: idFromDom }],
      toDOM: (node) => [
        "blockquote",
        {
          "data-block-id": blockIdOf(node),
          class: "my-2 border-l-2 border-border pl-4 text-muted-foreground",
        },
        0,
      ],
    },
    code_block: {
      ...coreNodeSpecs.code_block,
      parseDOM: [
        { tag: "pre", preserveWhitespace: "full", getAttrs: idFromDom },
      ],
      toDOM: (node) => [
        "pre",
        {
          "data-block-id": blockIdOf(node),
          dir: "ltr",
          class:
            "my-2 overflow-x-auto rounded-md bg-muted px-4 py-3 font-mono text-[13px] leading-5",
        },
        ["code", 0],
      ],
    },
    mermaid: {
      ...coreNodeSpecs.mermaid,
      parseDOM: [
        {
          tag: "pre",
          priority: 60,
          preserveWhitespace: "full",
          getAttrs: (dom: HTMLElement | string) =>
            typeof dom !== "string" && isMermaidPre(dom)
              ? idFromDom(dom)
              : false,
        },
      ],
      toDOM: (node) => [
        "pre",
        {
          "data-block-id": blockIdOf(node),
          "data-mermaid": "",
          dir: "ltr",
          class:
            "my-2 overflow-x-auto rounded-md bg-muted px-4 py-3 font-mono text-[13px] leading-5",
        },
        ["code", 0],
      ],
    },
    horizontal_rule: {
      ...coreNodeSpecs.horizontal_rule,
      parseDOM: [{ tag: "hr", getAttrs: idFromDom }],
      toDOM: (node) => [
        "div",
        { "data-block-id": blockIdOf(node), class: "py-3" },
        ["hr", { class: "border-border" }],
      ],
    },
    drawing: {
      ...coreNodeSpecs.drawing,
      parseDOM: [
        {
          tag: "div[data-drawing-id]",
          getAttrs: (dom: HTMLElement | string) =>
            typeof dom === "string"
              ? false
              : {
                  ...idFromDom(dom),
                  drawingId: dom.getAttribute("data-drawing-id"),
                  snapshot: dom.getAttribute("data-drawing-snapshot"),
                },
        },
      ],
      toDOM: (node) => [
        "div",
        {
          "data-block-id": blockIdOf(node),
          "data-drawing-id": node.attrs.drawingId as string | null,
          "data-drawing-snapshot": node.attrs.snapshot as string | null,
          class: "my-2 min-h-24 rounded-md border border-border",
        },
      ],
    },
    image: {
      ...coreNodeSpecs.image,
      parseDOM: [
        {
          tag: "figure[data-file-image]",
          getAttrs: (dom: HTMLElement | string) => {
            if (typeof dom === "string") return false
            const width = Number(dom.getAttribute("data-display-width"))
            return {
              ...idFromDom(dom),
              fileId: dom.getAttribute("data-file-id"),
              caption: dom.getAttribute("data-caption") ?? "",
              displayWidth: Number.isFinite(width) && width > 0 ? width : null,
            }
          },
        },
      ],
      toDOM: (node) => [
        "figure",
        {
          "data-file-image": "",
          "data-block-id": blockIdOf(node),
          "data-file-id": node.attrs.fileId as string | null,
          "data-caption": node.attrs.caption as string,
          "data-display-width":
            node.attrs.displayWidth === null
              ? null
              : String(node.attrs.displayWidth as number),
          class: "my-2 min-h-24 rounded-md bg-muted",
        },
      ],
    },
    file: {
      ...coreNodeSpecs.file,
      parseDOM: [
        {
          tag: "div[data-file-block]",
          getAttrs: (dom: HTMLElement | string) =>
            typeof dom === "string"
              ? false
              : {
                  ...idFromDom(dom),
                  fileId: dom.getAttribute("data-file-id"),
                  caption: dom.getAttribute("data-caption") ?? "",
                },
        },
      ],
      toDOM: (node) => [
        "div",
        {
          "data-file-block": "",
          "data-block-id": blockIdOf(node),
          "data-file-id": node.attrs.fileId as string | null,
          "data-caption": node.attrs.caption as string,
          class: "my-2 min-h-14 rounded-md border border-border",
        },
      ],
    },
    bullet_list: {
      ...coreNodeSpecs.bullet_list,
      parseDOM: [{ tag: "ul:not([data-checklist])", getAttrs: idFromDom }],
      toDOM: (node) => [
        "ul",
        {
          "data-block-id": blockIdOf(node),
          class: "my-1 list-disc pl-6 marker:text-muted-foreground",
        },
        0,
      ],
    },
    ordered_list: {
      ...coreNodeSpecs.ordered_list,
      parseDOM: [
        {
          tag: "ol",
          getAttrs: (dom: HTMLElement | string) => ({
            ...idFromDom(dom),
            order:
              typeof dom === "string"
                ? 1
                : Number(dom.getAttribute("start") ?? 1),
          }),
        },
      ],
      toDOM: (node) => [
        "ol",
        {
          "data-block-id": blockIdOf(node),
          start: node.attrs.order === 1 ? null : (node.attrs.order as number),
          class: "my-1 list-decimal pl-6 marker:text-muted-foreground",
        },
        0,
      ],
    },
    list_item: {
      ...coreNodeSpecs.list_item,
      parseDOM: [
        { tag: "ul:not([data-checklist]) > li, ol > li", getAttrs: idFromDom },
      ],
      toDOM: (node) => [
        "li",
        { "data-block-id": blockIdOf(node), class: "pl-1 [&>p]:my-0.5" },
        0,
      ],
    },
    task_list: {
      ...coreNodeSpecs.task_list,
      parseDOM: [{ tag: "ul[data-checklist]", getAttrs: idFromDom }],
      toDOM: (node) => [
        "ul",
        {
          "data-block-id": blockIdOf(node),
          "data-checklist": "",
          class: "my-1",
        },
        0,
      ],
    },
    task_item: {
      ...coreNodeSpecs.task_item,
      parseDOM: [
        {
          tag: "ul[data-checklist] > li",
          getAttrs: (dom: HTMLElement | string) => ({
            ...idFromDom(dom),
            checked:
              typeof dom !== "string" && dom.hasAttribute("data-checked"),
          }),
        },
      ],
      toDOM: (node) => [
        "li",
        {
          "data-block-id": blockIdOf(node),
          "data-checked": node.attrs.checked ? "" : null,
        },
        0,
      ],
    },
    collapsible: {
      ...coreNodeSpecs.collapsible,
      parseDOM: [
        {
          tag: "div[data-collapsible]",
          getAttrs: (dom: HTMLElement | string) => ({
            ...idFromDom(dom),
            open: typeof dom !== "string" && dom.hasAttribute("data-open"),
          }),
        },
      ],
      toDOM: (node): DOMOutputSpec => [
        "div",
        {
          "data-block-id": blockIdOf(node),
          "data-collapsible": "",
          "data-open": node.attrs.open ? "" : null,
        },
        0,
      ],
    },
    text: coreNodeSpecs.text,
    activity: {
      ...coreNodeSpecs.activity,
      parseDOM: [
        {
          tag: "span[data-activity-id]",
          getAttrs: (dom: HTMLElement | string) => {
            const activityId =
              typeof dom === "string"
                ? null
                : dom.getAttribute("data-activity-id")
            return activityId ? { activityId } : false
          },
        },
      ],
      toDOM: (node) => [
        "span",
        { "data-activity-id": node.attrs.activityId as string },
      ],
    },
    mention: {
      ...coreNodeSpecs.mention,
      parseDOM: [
        {
          tag: "span[data-mention-id]",
          getAttrs: (dom: HTMLElement | string) => {
            const targetId =
              typeof dom === "string"
                ? null
                : dom.getAttribute("data-mention-id")
            return targetId ? { targetKind: "document", targetId } : false
          },
        },
      ],
      toDOM: (node) => [
        "span",
        {
          "data-mention-id": node.attrs.targetId as string,
          "data-mention-kind": node.attrs.targetKind as string,
        },
      ],
    },
    hard_break: {
      ...coreNodeSpecs.hard_break,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
  } satisfies Record<keyof typeof coreNodeSpecs, NodeSpec>,
  marks: {
    link: {
      ...coreMarkSpecs.link,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom: HTMLElement | string) => {
            const href =
              typeof dom === "string" ? null : dom.getAttribute("href")
            return href && isSafeHref(href) ? { href } : false
          },
        },
      ],
      // Marks synced from another device never pass parseDOM, so the href is checked again here.
      toDOM: (mark) => {
        const href: unknown = mark.attrs.href
        if (typeof href !== "string" || !isSafeHref(href)) return ["span", {}, 0]
        return [
          "a",
          {
            href,
            title: href,
            rel: "noopener noreferrer nofollow",
            class:
              "text-accent-text underline decoration-accent-text/40 underline-offset-2",
          },
          0,
        ]
      },
    },
    strong: {
      ...coreMarkSpecs.strong,
      parseDOM: [
        { tag: "strong" },
        { tag: "b" },
        { style: "font-weight=bold" },
      ],
      toDOM: () => ["strong", { class: "font-semibold" }, 0],
    },
    em: {
      ...coreMarkSpecs.em,
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
    strike: {
      ...coreMarkSpecs.strike,
      parseDOM: [{ tag: "s" }, { tag: "del" }],
      toDOM: () => ["s", 0],
    },
    code: {
      ...coreMarkSpecs.code,
      parseDOM: [{ tag: "code" }],
      toDOM: () => [
        "code",
        {
          class:
            "rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.85em] text-accent-text",
        },
        0,
      ],
    },
  } satisfies Record<keyof typeof coreMarkSpecs, MarkSpec>,
})

function headingClass(node: Node) {
  switch (node.attrs.level) {
    case 1:
      return "mt-6 mb-2 text-2xl leading-8 font-semibold tracking-tight"
    case 2:
      return "mt-5 mb-1.5 text-xl leading-7 font-semibold"
    default:
      return "mt-4 mb-1 text-lg leading-6 font-semibold"
  }
}

const nodes = schema.nodes
const marks = schema.marks

export { marks, nodes, schema }

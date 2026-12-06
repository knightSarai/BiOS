import { Schema, type MarkSpec, type NodeSpec } from "prosemirror-model"

// 2 added the image and file blocks; a version-1 client must not open a body that has them.
const SCHEMA_VERSION = 2

const blockId = { id: { default: null as string | null } }

const MAX_IMAGE_WIDTH = 4096

// Every reader of a stored width (markdown, pasted HTML) goes through this, so a width one
// accepts the others accept too.
const imageWidthOf = (value: string | null | undefined) => {
  if (value === null || value === undefined || !/^\d{1,4}$/.test(value)) return null
  const width = Number(value)
  return width > 0 && width <= MAX_IMAGE_WIDTH ? width : null
}

const coreNodeSpecs = {
  doc: { content: "title block+" },
  title: {
    content: "text*",
    marks: "",
    defining: true,
  },
  paragraph: {
    group: "block",
    content: "inline*",
    attrs: blockId,
  },
  heading: {
    group: "block",
    content: "inline*",
    defining: true,
    attrs: { ...blockId, level: { default: 1 } },
  },
  blockquote: {
    group: "block",
    content: "paragraph+",
    defining: true,
    attrs: blockId,
  },
  code_block: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: { ...blockId, language: { default: "" } },
  },
  mermaid: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: blockId,
  },
  horizontal_rule: {
    group: "block",
    attrs: blockId,
  },
  drawing: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      ...blockId,
      drawingId: { default: null as string | null },
      // Shapes travel with a copied block, so pasting into another
      // document (its own Y.Doc) still has the drawing.
      snapshot: { default: null as string | null },
    },
  },
  image: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      ...blockId,
      fileId: { default: null as string | null },
      caption: { default: "" },
      displayWidth: { default: null as number | null },
    },
  },
  file: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      ...blockId,
      fileId: { default: null as string | null },
      caption: { default: "" },
    },
  },
  bullet_list: {
    group: "block",
    content: "list_item+",
    attrs: blockId,
  },
  ordered_list: {
    group: "block",
    content: "list_item+",
    attrs: { ...blockId, order: { default: 1 } },
  },
  list_item: {
    content: "paragraph block*",
    defining: true,
    attrs: blockId,
  },
  task_list: {
    group: "block",
    content: "task_item+",
    attrs: blockId,
  },
  task_item: {
    content: "paragraph block*",
    defining: true,
    attrs: { ...blockId, checked: { default: false } },
  },
  collapsible: {
    group: "block",
    content: "paragraph block*",
    defining: true,
    attrs: { ...blockId, open: { default: true } },
  },
  text: { group: "inline" },
  activity: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    attrs: { activityId: {} },
    leafText: () => "",
  },
  mention: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    attrs: { targetKind: { default: "document" }, targetId: {} },
    leafText: () => "",
  },
  hard_break: {
    inline: true,
    group: "inline",
    selectable: false,
  },
} satisfies Record<string, NodeSpec>

const coreMarkSpecs = {
  link: {
    attrs: { href: {} },
    inclusive: false,
  },
  strong: {},
  em: {},
  strike: {},
  code: {
    excludes: "_",
  },
} satisfies Record<string, MarkSpec>

type CoreNodeName = keyof typeof coreNodeSpecs
type CoreMarkName = keyof typeof coreMarkSpecs

const coreSchema = new Schema<CoreNodeName, CoreMarkName>({
  nodes: coreNodeSpecs,
  marks: coreMarkSpecs,
})

const coreNodes = coreSchema.nodes
const coreMarks = coreSchema.marks

export {
  coreMarks,
  coreMarkSpecs,
  coreNodes,
  coreNodeSpecs,
  coreSchema,
  imageWidthOf,
  SCHEMA_VERSION,
}
export type { CoreMarkName, CoreNodeName }

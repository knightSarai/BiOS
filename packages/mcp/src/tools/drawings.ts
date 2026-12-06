import * as Y from "yjs"
import { z } from "zod"
import { appendContent, bytesToBase64, uuidV7, type ContentOwner } from "@knight-os/data"
import {
  applyChanges,
  applyToShapes,
  arrowSegment,
  boundsOf,
  boxesById,
  byZ,
  DEFAULT_SHAPE_STYLE,
  DRAWING_COLORS,
  drawingBounds,
  drawingOf,
  ensureDrawing,
  isBox,
  nextZ,
  readShapes,
  removeChanges,
  restoreDrawing,
  shapeSchema,
  STROKE_WIDTHS,
  type ArrowEnd,
  type Box,
  type BoxKind,
  type BoxShape,
  type Shape,
  type ShapeChange,
} from "@knight-os/drawing"
import {
  DOCUMENT_FRAGMENT,
  isNewerSchemaVersion,
  patchYDocBody,
  SCHEMA_VERSION,
  stampSchemaVersion,
  UnsupportedSchemaVersionError,
  type ContentPatchOp,
} from "@knight-os/editor-core"
import { atomically, type McpServerContext } from "../context"
import { assertExpectedHead, labelResolvers, loadDoc } from "../content-bridge"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError } from "../errors"
import { resolveActivity, resolveDocument } from "../resolvers"
import { nonEmpty, ref } from "../shapes"

const SHAPE_KINDS = ["rect", "ellipse", "diamond", "arrow", "text", "pen"] as const

const LAYOUTS = ["flow", "row", "column", "grid"] as const

type Layout = (typeof LAYOUTS)[number]

const LAYOUT_GAP = 80
const GRID_COLUMNS = 3

const drawingOwnerSchema = z.strictObject({ kind: z.enum(["document", "activity"]), ref })

const DRAWING_ID = /^[A-Za-z0-9_-]{1,64}$/

const drawingIdSchema = nonEmpty.refine((value) => DRAWING_ID.test(value), "A drawing id from get_drawing.")

const MAX_PEN_POINTS_IN = 2_000

// Checked by refines rather than tuples, enums and minimums, so each of the three shape lists
// in save_drawing's schema stays small; the tool description names the allowed values.
const point = z
  .array(z.number())
  .refine((value) => value.length === 2, "A point is [x, y].")
  .transform(([x = 0, y = 0]): [number, number] => [x, y])
const colorSchema = z
  .string()
  .refine((value) => DRAWING_COLORS.some((color) => color === value), `Use one of ${DRAWING_COLORS.join(", ")}.`)
  .transform((value) => DRAWING_COLORS.find((color) => color === value) ?? "foreground")
const positive = z.number().refine((value) => value > 0, "Must be more than 0.")
const endSchema = z.union([nonEmpty, point])

// One flat object per shape instead of a union per kind keeps tools/list small; the fields
// each kind takes are checked in code.
const shapeFields = {
  label: z.string().optional(),
  text: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  w: positive.optional(),
  h: positive.optional(),
  from: endSchema.optional(),
  to: endSchema.optional(),
  points: z.array(point).max(MAX_PEN_POINTS_IN).optional(),
  size: z.enum(["s", "m", "l"]).optional(),
  stroke: colorSchema.optional(),
  fill: colorSchema.nullable().optional(),
  width: z.literal(STROKE_WIDTHS).optional(),
  dashed: z.boolean().optional(),
  rough: z.boolean().optional(),
  z: z.number().optional(),
}

// One schema for shapes[], add[] and update[], so tools/list carries the shape fields once;
// kind (to add) and id (to update) are checked in code.
const shapeEntrySchema = z.strictObject({
  kind: z.enum(SHAPE_KINDS).optional(),
  id: nonEmpty.optional(),
  ...shapeFields,
}).meta({ id: "shape" })

type ShapeEntry = z.infer<typeof shapeEntrySchema>
type ShapeInput = ShapeEntry & { kind: ShapeKind }
type ShapeUpdate = Omit<ShapeEntry, "kind" | "id"> & { id: string }
type ShapeField = keyof typeof shapeFields
type ShapeKind = (typeof SHAPE_KINDS)[number]
type FieldsOf = Record<ShapeKind, readonly ShapeField[]>

const BOX_FIELDS = ["label", "x", "y", "w", "h", "stroke", "fill", "width", "dashed", "rough", "z"] as const

const KIND_FIELDS: FieldsOf = {
  rect: BOX_FIELDS,
  ellipse: BOX_FIELDS,
  diamond: BOX_FIELDS,
  arrow: ["from", "to", "label", "stroke", "width", "dashed", "rough", "z"],
  text: ["text", "x", "y", "size", "stroke", "z"],
  pen: ["points", "stroke", "width", "dashed", "rough", "z"],
}

const positionSchema = z
  .union([
    z.enum(["append", "prepend"]),
    z
      .strictObject({ afterBlockId: nonEmpty.optional(), beforeBlockId: nonEmpty.optional(), afterAnchor: nonEmpty.optional() })
      .refine((value) => Object.values(value).filter((each) => each !== undefined).length === 1, "Pass exactly one of afterBlockId, beforeBlockId or afterAnchor."),
  ])
  .describe('Where a new drawing goes; default "append".')

type Position = z.infer<typeof positionSchema>

const toShapeInput = (entry: ShapeEntry, index: number): ShapeInput => {
  const { kind } = entry
  if (kind === undefined) {
    throw shapeError("INVALID_SHAPE", `New shape ${entry.id ?? `#${index + 1}`} needs a kind.`, `Pass kind: ${SHAPE_KINDS.join("|")}.`)
  }
  return { ...entry, kind }
}

const toShapeUpdate = (entry: ShapeEntry): ShapeUpdate => {
  const { kind, id, ...fields } = entry
  if (id === undefined) {
    throw shapeError("INVALID_SHAPE", "Each update needs the id of the shape to change.", "Use get_drawing to see the shape ids.")
  }
  if (kind !== undefined) {
    throw shapeError("INVALID_SHAPE", `Shape ${id}'s kind can't change.`, "Remove it and add a new shape of the other kind.")
  }
  return { ...fields, id }
}

const shapeError = (code: string, message: string, nextStep: string, details: Record<string, unknown> = {}) =>
  new McpToolError(code, message, { nextStep, details })

const invalidShape = (id: string, kind: ShapeKind, reason: string) =>
  shapeError(
    "INVALID_SHAPE",
    `Shape ${id} (${kind}) ${reason}.`,
    `A ${kind} takes: ${KIND_FIELDS[kind].join(", ")}.`
  )

const assertFields = (id: string, kind: ShapeKind, input: Partial<Record<ShapeField, unknown>>) => {
  const allowed: readonly string[] = KIND_FIELDS[kind]
  const stray = Object.entries(input)
    .filter(([key, value]) => key in shapeFields && value !== undefined && !allowed.includes(key))
    .map(([key]) => key)
  if (stray.length > 0) throw invalidShape(id, kind, `doesn't take ${stray.join(", ")}`)
}

const round = (value: number) => Math.round(value * 10) / 10

const roundBox = (box: Box | null) =>
  box && { x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h) }

// Character-count estimate, matching how the canvas sizes label backgrounds.
const autoSize = (kind: BoxKind, label: string) => {
  const lines = label.split("\n")
  const longest = Math.max(0, ...lines.map((line) => line.length))
  const w = Math.max(140, longest * 10 + 44)
  const h = Math.max(64, lines.length * 24 + 32)
  if (kind === "diamond") return { w: Math.round(w * 1.4), h: Math.round(h * 1.6) }
  if (kind === "ellipse") return { w: Math.round(w * 1.2), h: Math.round(h * 1.25) }
  return { w, h }
}

const toEnd = (end: string | [number, number]): ArrowEnd =>
  typeof end === "string" ? { shapeId: end, x: 0, y: 0 } : { shapeId: null, x: end[0], y: end[1] }

const isBoxKind = (kind: ShapeKind): kind is BoxKind =>
  kind === "rect" || kind === "ellipse" || kind === "diamond"

type Pending = { shape: Shape; autoPlaced: boolean }

const buildShape = (input: ShapeInput, id: string, order: number): Pending => {
  assertFields(id, input.kind, input)
  const style = DEFAULT_SHAPE_STYLE
  const line = {
    id,
    z: input.z ?? order,
    stroke: input.stroke ?? style.stroke,
    width: input.width ?? style.width,
    dashed: input.dashed ?? style.dashed,
    rough: input.rough ?? style.rough,
  }
  const kind = input.kind
  if (isBoxKind(kind)) {
    if ((input.x === undefined) !== (input.y === undefined)) {
      throw invalidShape(id, kind, "needs both x and y, or neither (to be laid out)")
    }
    const label = input.label ?? ""
    const size = autoSize(kind, label)
    return {
      shape: {
        ...line,
        kind,
        x: input.x ?? 0,
        y: input.y ?? 0,
        w: input.w ?? size.w,
        h: input.h ?? size.h,
        fill: input.fill === undefined ? style.fill : input.fill,
        label,
      },
      autoPlaced: input.x === undefined,
    }
  }
  switch (kind) {
    case "arrow":
      if (input.from === undefined || input.to === undefined) {
        throw invalidShape(id, kind, "needs from and to")
      }
      return {
        shape: { ...line, kind, start: toEnd(input.from), end: toEnd(input.to), label: input.label ?? "" },
        autoPlaced: false,
      }
    case "text":
      if (input.text === undefined || input.x === undefined || input.y === undefined) {
        throw invalidShape(id, kind, "needs text, x and y")
      }
      return {
        shape: { ...line, kind, x: input.x, y: input.y, text: input.text, size: input.size ?? "m" },
        autoPlaced: false,
      }
    case "pen":
      if (!input.points?.length) throw invalidShape(id, kind, "needs at least one point")
      return { shape: { ...line, kind, points: input.points }, autoPlaced: false }
  }
}

const applyUpdate = (shape: Shape, update: ShapeUpdate): Shape => {
  const { id: _id, ...fields } = update
  assertFields(shape.id, shape.kind, fields)
  const { from, to, ...rest } = fields
  const next: Record<string, unknown> = { ...shape }
  for (const [key, value] of Object.entries(rest)) if (value !== undefined) next[key] = value
  if (shape.kind === "arrow") {
    if (from !== undefined) next.start = toEnd(from)
    if (to !== undefined) next.end = toEnd(to)
  }
  // A longer label grows its box rather than spilling out of it.
  if (isBox(shape) && update.label !== undefined) {
    const size = autoSize(shape.kind, update.label)
    if (update.w === undefined) next.w = Math.max(shape.w, size.w)
    if (update.h === undefined) next.h = Math.max(shape.h, size.h)
  }
  const parsed = shapeSchema.safeParse(next)
  if (!parsed.success) throw invalidShape(shape.id, shape.kind, z.prettifyError(parsed.error))
  return parsed.data
}

type Edge = { from: string; to: string }

// Longest-path depth over the arrows, so each box sits one column right of its furthest
// parent. A cycle is broken at its first box in input order, so every box gets a column.
const flowColumns = (boxes: readonly BoxShape[], edges: readonly Edge[]) => {
  const ids = boxes.map((box) => box.id)
  const outgoing = new Map<string, string[]>(ids.map((id) => [id, []]))
  const indegree = new Map(ids.map((id) => [id, 0]))
  for (const edge of edges) {
    if (edge.from === edge.to || !outgoing.has(edge.from) || !outgoing.has(edge.to)) continue
    outgoing.get(edge.from)!.push(edge.to)
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
  }
  const depth = new Map<string, number>()
  const done = new Set<string>()
  const queue = ids.filter((id) => indegree.get(id) === 0)
  for (const id of queue) depth.set(id, 0)
  while (done.size < ids.length) {
    if (queue.length === 0) {
      const next = ids.find((id) => !done.has(id))!
      const deepest = Math.max(-1, ...[...done].map((id) => depth.get(id) ?? 0))
      depth.set(next, depth.get(next) ?? deepest + 1)
      queue.push(next)
    }
    const id = queue.shift()!
    if (done.has(id)) continue
    done.add(id)
    for (const to of outgoing.get(id) ?? []) {
      if (done.has(to)) continue
      depth.set(to, Math.max(depth.get(to) ?? 0, (depth.get(id) ?? 0) + 1))
      const remaining = (indegree.get(to) ?? 0) - 1
      indegree.set(to, remaining)
      if (remaining === 0) queue.push(to)
    }
  }
  const columns: BoxShape[][] = []
  for (const box of boxes) (columns[depth.get(box.id) ?? 0] ??= []).push(box)
  return columns.filter((column) => column.length > 0)
}

const layOutFlow = (boxes: readonly BoxShape[], edges: readonly Edge[], origin: { x: number; y: number }) => {
  const columns = flowColumns(boxes, edges)
  const heightOf = (column: readonly BoxShape[]) =>
    column.reduce((sum, box) => sum + box.h, 0) + LAYOUT_GAP * (column.length - 1)
  const tallest = Math.max(...columns.map(heightOf))
  let x = origin.x
  for (const column of columns) {
    const columnW = Math.max(...column.map((box) => box.w))
    let y = origin.y + (tallest - heightOf(column)) / 2
    for (const box of column) {
      box.x = x + (columnW - box.w) / 2
      box.y = y
      y += box.h + LAYOUT_GAP
    }
    x += columnW + LAYOUT_GAP
  }
}

const layOut = (boxes: BoxShape[], layout: Layout, edges: readonly Edge[], origin: { x: number; y: number }) => {
  if (boxes.length === 0) return
  if (layout === "flow") return layOutFlow(boxes, edges, origin)
  const maxW = Math.max(...boxes.map((box) => box.w))
  const maxH = Math.max(...boxes.map((box) => box.h))
  let cursor = 0
  boxes.forEach((box, index) => {
    if (layout === "row") {
      box.x = origin.x + cursor
      box.y = origin.y + (maxH - box.h) / 2
      cursor += box.w + LAYOUT_GAP
    } else if (layout === "column") {
      box.x = origin.x + (maxW - box.w) / 2
      box.y = origin.y + cursor
      cursor += box.h + LAYOUT_GAP
    } else {
      const column = index % GRID_COLUMNS
      const row = Math.floor(index / GRID_COLUMNS)
      box.x = origin.x + column * (maxW + LAYOUT_GAP) + (maxW - box.w) / 2
      box.y = origin.y + row * (maxH + LAYOUT_GAP) + (maxH - box.h) / 2
    }
  })
}

const boundEndsOf = (shape: Shape) =>
  shape.kind === "arrow"
    ? [shape.start.shapeId, shape.end.shapeId].filter((id): id is string => id !== null)
    : []

// Bound ends keep the point where they meet their box, so the arrow stays put if the box
// later disappears on another device.
const settleArrows = (shapes: readonly Shape[], touched: ReadonlySet<string>): Shape[] => {
  const boxes = boxesById(shapes)
  return shapes.map((shape) => {
    if (shape.kind !== "arrow") return shape
    const ends = boundEndsOf(shape)
    for (const id of ends) {
      if (!boxes.has(id)) {
        throw shapeError(
          "SHAPE_NOT_FOUND",
          `Arrow ${shape.id} points at "${id}", which is not a box in this drawing.`,
          "Bind from/to to the id of a rect, ellipse or diamond (in this call or already drawn), or pass [x, y] for a free end.",
          { availableShapeIds: [...boxes.keys()] }
        )
      }
    }
    if (!touched.has(shape.id) && !ends.some((id) => touched.has(id))) return shape
    const segment = arrowSegment(shape, boxes)
    return {
      ...shape,
      start: shape.start.shapeId ? { shapeId: shape.start.shapeId, x: round(segment.x1), y: round(segment.y1) } : shape.start,
      end: shape.end.shapeId ? { shapeId: shape.end.shapeId, x: round(segment.x2), y: round(segment.y2) } : shape.end,
    }
  })
}

type DrawingEdit = {
  shapes?: ShapeInput[]
  add?: ShapeInput[]
  update?: ShapeUpdate[]
  remove?: string[]
  layout?: Layout
}

const overlaps = (a: BoxShape, b: BoxShape) =>
  a.x < b.x + b.w + LAYOUT_GAP / 2 &&
  b.x < a.x + a.w + LAYOUT_GAP / 2 &&
  a.y < b.y + b.h + LAYOUT_GAP / 2 &&
  b.y < a.y + a.h + LAYOUT_GAP / 2

// A new box joined by an arrow to a box already in place goes under that box, pushed further
// down past anything it would sit on, instead of joining the free layout below everything.
const placeNextToAnchors = (placed: readonly Pending[], fixed: readonly Shape[], all: readonly Shape[]) => {
  const obstacles = fixed.filter(isBox)
  const anchors = new Map(obstacles.map((box) => [box.id, box]))
  const anchored = new Set<string>()
  for (const each of placed) {
    const box = each.shape
    if (!each.autoPlaced || !isBox(box)) continue
    const anchor = all
      .flatMap((shape) =>
        shape.kind !== "arrow"
          ? []
          : shape.start.shapeId === box.id
            ? [shape.end.shapeId]
            : shape.end.shapeId === box.id
              ? [shape.start.shapeId]
              : []
      )
      .map((id) => (id === null ? undefined : anchors.get(id)))
      .find((candidate) => candidate !== undefined)
    if (!anchor) continue
    box.x = anchor.x + (anchor.w - box.w) / 2
    box.y = anchor.y + anchor.h + LAYOUT_GAP
    let blocker = obstacles.find((other) => overlaps(box, other))
    while (blocker) {
      box.y = blocker.y + blocker.h + LAYOUT_GAP
      blocker = obstacles.find((other) => overlaps(box, other))
    }
    obstacles.push(box)
    anchors.set(box.id, box)
    anchored.add(box.id)
  }
  return anchored
}

const planShapes = (existing: readonly Shape[], edit: DrawingEdit) => {
  const replacing = edit.shapes !== undefined
  const known = new Map(existing.map((shape) => [shape.id, shape]))
  const missing = (ids: readonly string[]) => {
    const unknown = ids.filter((id) => !known.has(id))
    if (unknown.length === 0) return
    throw shapeError(
      "SHAPE_NOT_FOUND",
      `No shape with id ${unknown.join(", ")} in this drawing.`,
      "Use get_drawing to see the shape ids.",
      { availableShapeIds: [...known.keys()] }
    )
  }
  let shapes: Shape[] = replacing ? [] : [...existing]
  if (!replacing && edit.remove?.length) {
    missing(edit.remove)
    shapes = applyToShapes(shapes, removeChanges(shapes, new Set(edit.remove)))
  }
  const touched = new Set<string>()
  if (!replacing && edit.update?.length) {
    missing(edit.update.map((each) => each.id))
    const updates = new Map(edit.update.map((each) => [each.id, each]))
    shapes = shapes.map((shape) => {
      const update = updates.get(shape.id)
      if (!update) return shape
      touched.add(shape.id)
      return applyUpdate(shape, update)
    })
  }
  const inputs = (replacing ? edit.shapes : edit.add) ?? []
  const taken = new Set(shapes.map((shape) => shape.id))
  const used = new Set([...taken, ...existing.map((shape) => shape.id)])
  const counters = new Map<string, number>()
  const freshId = (kind: string) => {
    let n = counters.get(kind) ?? 0
    let id: string
    do id = `${kind}-${++n}`
    while (used.has(id) || inputs.some((input) => input.id === id))
    counters.set(kind, n)
    return id
  }
  let order = replacing ? 1 : nextZ(shapes)
  const placed: Pending[] = []
  for (const input of inputs) {
    if (input.id !== undefined && taken.has(input.id)) {
      throw shapeError(
        "SHAPE_ID_TAKEN",
        `A shape with id ${input.id} already exists.`,
        replacing ? "Give each shape its own id." : "Use update to change it, or pick a new id."
      )
    }
    const id = input.id ?? freshId(input.kind)
    taken.add(id)
    touched.add(id)
    placed.push(buildShape(input, id, order++))
  }
  const all = [...shapes, ...placed.map((each) => each.shape)]
  const fixed = [...shapes, ...placed.filter((each) => !each.autoPlaced).map((each) => each.shape)]
  const anchored = replacing ? new Set<string>() : placeNextToAnchors(placed, fixed, all)
  const auto = placed.flatMap((each) =>
    each.autoPlaced && isBox(each.shape) && !anchored.has(each.shape.id) ? [each.shape] : []
  )
  for (const each of placed) if (anchored.has(each.shape.id)) fixed.push(each.shape)
  const fixedBounds = drawingBounds(fixed.filter((shape) => shape.kind !== "arrow"))
  const origin = fixedBounds ? { x: fixedBounds.x, y: fixedBounds.y + fixedBounds.h + LAYOUT_GAP } : { x: 0, y: 0 }
  const autoIds = new Set(auto.map((box) => box.id))
  const edges = all.flatMap((shape) =>
    shape.kind === "arrow" &&
    shape.start.shapeId !== null &&
    shape.end.shapeId !== null &&
    autoIds.has(shape.start.shapeId) &&
    autoIds.has(shape.end.shapeId)
      ? [{ from: shape.start.shapeId, to: shape.end.shapeId }]
      : []
  )
  layOut(auto, edit.layout ?? (edges.length > 0 ? "flow" : "row"), edges, origin)
  const final = settleArrows(all, touched)
  return final.map((shape) => shapeSchema.parse(shape)).sort(byZ)
}

const changesBetween = (before: readonly Shape[], after: readonly Shape[]): ShapeChange[] => {
  const previous = new Map(before.map((shape) => [shape.id, shape]))
  const kept = new Set(after.map((shape) => shape.id))
  const changes: ShapeChange[] = before
    .filter((shape) => !kept.has(shape.id))
    .map((shape) => ({ type: "remove", id: shape.id }))
  for (const shape of after) {
    const old = previous.get(shape.id)
    if (!old || old.kind !== shape.kind) {
      changes.push({ type: "add", shape })
      continue
    }
    const fields: Record<string, unknown> = {}
    const previousFields = new Map(Object.entries(old))
    for (const [key, value] of Object.entries(shape)) {
      if (JSON.stringify(previousFields.get(key)) !== JSON.stringify(value)) fields[key] = value
    }
    if (Object.keys(fields).length > 0) changes.push({ type: "update", id: shape.id, fields })
  }
  return changes
}

type DrawingBlock = { drawingId: string; blockId: string | null; snapshot: string | null; element: Y.XmlElement }

const drawingBlocks = (ydoc: Y.Doc): DrawingBlock[] => {
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const blocks: DrawingBlock[] = []
  for (const node of fragment.createTreeWalker((each) => each instanceof Y.XmlElement && each.nodeName === "drawing")) {
    if (!(node instanceof Y.XmlElement)) continue
    const drawingId = node.getAttribute("drawingId")
    if (typeof drawingId !== "string") continue
    const blockId = node.getAttribute("id")
    const snapshot = node.getAttribute("snapshot")
    blocks.push({
      drawingId,
      blockId: typeof blockId === "string" ? blockId : null,
      snapshot: typeof snapshot === "string" ? snapshot : null,
      element: node,
    })
  }
  return blocks
}

const snapshotShapes = (snapshot: string | null): Shape[] => {
  if (!snapshot) return []
  try {
    const raw: unknown = JSON.parse(snapshot)
    if (!Array.isArray(raw)) return []
    return raw.flatMap((entry) => {
      const parsed = shapeSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}

const shapesOf = (ydoc: Y.Doc, drawingId: string, block: DrawingBlock | undefined) => {
  const drawing = drawingOf(ydoc, drawingId)
  return drawing ? readShapes(drawing) : snapshotShapes(block?.snapshot ?? null).sort(byZ)
}

const xy = (x: number, y: number) => [round(x), round(y)]

const styleOut = (shape: Shape) => ({
  stroke: shape.stroke === DEFAULT_SHAPE_STYLE.stroke ? undefined : shape.stroke,
  width: shape.width === DEFAULT_SHAPE_STYLE.width ? undefined : shape.width,
  dashed: shape.dashed || undefined,
  rough: shape.rough || undefined,
})

const MAX_PEN_POINTS = 20

const shapeOut = (shape: Shape, boxes: ReadonlyMap<string, BoxShape>) => {
  const base = { id: shape.id, kind: shape.kind, z: shape.z }
  switch (shape.kind) {
    case "rect":
    case "ellipse":
    case "diamond":
      return {
        ...base,
        label: shape.label || undefined,
        x: round(shape.x),
        y: round(shape.y),
        w: round(shape.w),
        h: round(shape.h),
        fill: shape.fill ?? undefined,
        ...styleOut(shape),
      }
    case "arrow": {
      const segment = arrowSegment(shape, boxes)
      return {
        ...base,
        from: shape.start.shapeId ?? xy(shape.start.x, shape.start.y),
        to: shape.end.shapeId ?? xy(shape.end.x, shape.end.y),
        start: xy(segment.x1, segment.y1),
        end: xy(segment.x2, segment.y2),
        label: shape.label || undefined,
        ...styleOut(shape),
      }
    }
    case "text":
      return { ...base, text: shape.text, x: round(shape.x), y: round(shape.y), size: shape.size, stroke: styleOut(shape).stroke }
    case "pen":
      return {
        ...base,
        ...(shape.points.length <= MAX_PEN_POINTS
          ? { points: shape.points.map(([x, y]) => xy(x, y)) }
          : { pointCount: shape.points.length, bounds: roundBox(boundsOf(shape, boxes)) }),
        ...styleOut(shape),
      }
  }
}

const drawingOut = (shapes: readonly Shape[]) => {
  const boxes = boxesById(shapes)
  return {
    shapeCount: shapes.length,
    bounds: roundBox(drawingBounds(shapes)),
    shapes: shapes.map((shape) => shapeOut(shape, boxes)),
  }
}

const resolveDrawingOwner = async (
  ctx: McpServerContext,
  owner: z.infer<typeof drawingOwnerSchema>
): Promise<ContentOwner & { title: string }> => {
  if (owner.kind === "document") {
    const document = await resolveDocument(ctx, owner.ref)
    return { kind: "document", id: document.id, title: document.title }
  }
  const activity = await resolveActivity(ctx, owner.ref)
  return { kind: "activity", id: activity.id, title: activity.title }
}

const drawingTag = (drawingId: string) => `<bios-drawing id="${drawingId}" />`

const insertOp = (position: Position, drawingId: string): ContentPatchOp => {
  const tag = drawingTag(drawingId)
  if (position === "append" || position === "prepend") return { op: position, text: tag }
  if (position.afterBlockId) return { op: "insert_after_block", blockId: position.afterBlockId, markdown: tag }
  if (position.beforeBlockId) return { op: "insert_before_block", blockId: position.beforeBlockId, markdown: tag }
  return { op: "insert_after", anchor: position.afterAnchor ?? "", text: `\n\n${tag}\n\n` }
}

const newDrawingId = () => uuidV7().replaceAll("-", "").slice(-16)

export const registerDrawingTools = (register: ToolRegistrar) => {
  register({
    name: "get_drawing",
    title: "Get drawing",
    description:
      "Drawings in a document's or activity's body: without drawingId, each one's id, shapeCount and bounds; with it, its shapes (arrows give from/to box ids and end points).",
    access: "read",
    domain: "drawings",
    input: { owner: drawingOwnerSchema, drawingId: drawingIdSchema.optional() },
    run: async (args, ctx) => {
      const owner = await resolveDrawingOwner(ctx, args.owner)
      const { ydoc, head } = await loadDoc(ctx, owner)
      try {
        const blocks = drawingBlocks(ydoc)
        const ownerOut = { kind: owner.kind, id: owner.id, title: owner.title }
        if (args.drawingId === undefined) {
          return {
            owner: ownerOut,
            contentHead: head,
            drawings: blocks.map((block) => {
              const shapes = shapesOf(ydoc, block.drawingId, block)
              return {
                drawingId: block.drawingId,
                blockId: block.blockId,
                shapeCount: shapes.length,
                bounds: roundBox(drawingBounds(shapes)),
              }
            }),
          }
        }
        const block = blocks.find((each) => each.drawingId === args.drawingId)
        if (!block) {
          throw new McpToolError("DRAWING_NOT_FOUND", `No drawing ${args.drawingId} in this body.`, {
            nextStep: "Call get_drawing without drawingId to list the drawings here.",
            details: { availableDrawingIds: blocks.map((each) => each.drawingId) },
          })
        }
        return {
          owner: ownerOut,
          drawingId: block.drawingId,
          blockId: block.blockId,
          contentHead: head,
          ...drawingOut(shapesOf(ydoc, block.drawingId, block)),
        }
      } finally {
        ydoc.destroy()
      }
    },
  })

  register({
    name: "save_drawing",
    title: "Save drawing",
    description: `Draw diagrams (flowcharts, architecture, concept maps, sketches) in a document's or activity's body. Omit drawingId to create one at position; pass it to edit.
shapes[] replaces all shapes; add[], update[] and remove[] change some.
Kinds: rect|ellipse|diamond {id, label, x, y, w, h, fill}; arrow {from, to, label}; text {text, x, y, size s|m|l}; pen {points}.
Boxes without x/y are laid out by layout (flow|row|column|grid; flow, the default with arrows, branches along them) and sized to their label. Arrow from/to: a box id (stays bound) or [x, y].
Colours: ${DRAWING_COLORS.join("|")}. width 1|2|4, dashed, and rough: true for a hand-drawn look.`,
    access: "write",
    domain: "drawings",
    input: {
      owner: drawingOwnerSchema,
      drawingId: drawingIdSchema.optional(),
      position: positionSchema.optional(),
      layout: z.enum(LAYOUTS).optional(),
      shapes: z.array(shapeEntrySchema).max(200).optional().describe("Replaces every shape."),
      add: z.array(shapeEntrySchema).max(200).optional(),
      update: z.array(shapeEntrySchema).max(200).optional().describe("Changes by shape id."),
      remove: z.array(nonEmpty).max(200).optional().describe("Shape ids."),
      expectedHead: z.string().optional(),
    },
    run: async (args, ctx) => {
      const incremental = args.add !== undefined || args.update !== undefined || args.remove !== undefined
      if (args.shapes !== undefined && incremental) {
        throw new McpToolError("INVALID_ARGUMENTS", "Pass shapes, or add/update/remove, not both.", {
          nextStep: "Use shapes to redraw everything, or add/update/remove to change some shapes.",
        })
      }
      if (args.shapes === undefined && !incremental) {
        throw new McpToolError("INVALID_ARGUMENTS", "Nothing to draw.", {
          nextStep: "Pass shapes (a whole diagram) or add/update/remove.",
        })
      }
      return atomically(ctx, async (tctx) => {
        const owner = await resolveDrawingOwner(tctx, args.owner)
        const { ydoc, head } = await loadDoc(tctx, owner)
        try {
          const resolvers = await labelResolvers(tctx, ydoc)
          assertExpectedHead(ydoc, head, args.expectedHead, resolvers)
          if (isNewerSchemaVersion(ydoc, SCHEMA_VERSION)) throw new UnsupportedSchemaVersionError()
          const blocks = drawingBlocks(ydoc)
          if (args.drawingId !== undefined && !blocks.some((each) => each.drawingId === args.drawingId)) {
            throw new McpToolError("DRAWING_NOT_FOUND", `No drawing ${args.drawingId} in this body.`, {
              nextStep: "Omit drawingId to create a new drawing, or call get_drawing to list the drawings here.",
              details: { availableDrawingIds: blocks.map((each) => each.drawingId) },
            })
          }
          const drawingId = args.drawingId ?? newDrawingId()
          const block = blocks.find((each) => each.drawingId === drawingId)
          const existing = args.drawingId === undefined ? [] : shapesOf(ydoc, drawingId, block)
          const final = planShapes(existing, {
            shapes: args.shapes?.map(toShapeInput),
            add: args.add?.map(toShapeInput),
            update: args.update?.map(toShapeUpdate),
            remove: args.remove,
            layout: args.layout,
          })
          const changes = changesBetween(existing, final)
          const updates: Uint8Array[] = []
          const collect = (update: Uint8Array) => updates.push(update)
          ydoc.on("updateV2", collect)
          try {
            // One transaction: nested transacts (the body patch, restoreDrawing) join it.
            ydoc.transact(() => {
              if (block?.snapshot && !drawingOf(ydoc, drawingId)) restoreDrawing(ydoc, drawingId, block.snapshot)
              applyChanges(ensureDrawing(ydoc, drawingId), changes, null)
              if (!block) {
                patchYDocBody(ydoc, [insertOp(args.position ?? "append", drawingId)], resolvers)
              }
              const snapshot = JSON.stringify(final)
              for (const each of drawingBlocks(ydoc)) {
                if (each.drawingId !== drawingId) continue
                if (!block || each.snapshot !== null) each.element.setAttribute("snapshot", snapshot)
              }
              stampSchemaVersion(ydoc, SCHEMA_VERSION)
            })
          } finally {
            ydoc.off("updateV2", collect)
          }
          const contentHead =
            updates.length === 0
              ? head
              : (
                  await appendContent(tctx.useCaseContext, {
                    id: uuidV7(),
                    owner: { kind: owner.kind, id: owner.id },
                    update: bytesToBase64(Y.mergeUpdatesV2(updates)),
                  })
                ).head
          return {
            drawingId,
            owner: { kind: owner.kind, id: owner.id, title: owner.title },
            created: block ? undefined : true,
            contentHead,
            ...drawingOut(final),
          }
        } finally {
          ydoc.destroy()
        }
      })
    },
  })
}

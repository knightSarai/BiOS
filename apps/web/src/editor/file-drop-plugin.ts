import type { Node } from "prosemirror-model"
import {
  Plugin,
  Selection,
  type Command,
  type EditorState,
  type Transaction,
} from "prosemirror-state"
import type { EditorView } from "prosemirror-view"
import { Chain, insertAtomBlock } from "./commands"
import type { FileBlockKind, FileBridge, StartedUpload } from "./file-bridge"
import { nodes } from "./schema"

// Set by the slash menu: the picker opens once the transaction that removed "/image" lands.
const FILE_PICK_META = "filePick"

const fileBlockNodes = (uploads: readonly StartedUpload[]) =>
  uploads.map(({ fileId, kind }) =>
    kind === "image"
      ? nodes.image.create({ fileId })
      : nodes.file.create({ fileId })
  )

const insertFileBlocks = (uploads: readonly StartedUpload[]): Command =>
  insertAtomBlock(fileBlockNodes(uploads))

const canInsertFileBlocks = (state: EditorState) =>
  insertAtomBlock([nodes.file.create()])(state)

const insertFileBlocksAt =
  (pos: number, uploads: readonly StartedUpload[]): Command =>
  (state, dispatch) => {
    const chain = new Chain(state)
    chain.run((current, run) => {
      const $pos = current.doc.resolve(Math.min(pos, current.doc.content.size))
      run?.(current.tr.setSelection(Selection.near($pos)))
      return true
    })
    if (!chain.run(insertFileBlocks(uploads))) return false
    return dispatch ? chain.dispatch(dispatch) : true
  }

const filesOf = (list: FileList | null | undefined) =>
  list ? Array.from(list) : []

// Some browsers expose a pasted file only through the clipboard's items.
const clipboardFilesOf = (data: DataTransfer | null | undefined) => {
  if (!data) return []
  const files = filesOf(data.files)
  if (files.length > 0) return files
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null)
}

// Nautilus writes a marker and the action ahead of the file addresses it copies.
const NAUTILUS_MARKER = "x-special/nautilus-clipboard"

const lastPathSegment = (line: string) => line.split(/[\\/]/).at(-1) ?? line

const listingLinesOf = (text: string) => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return lines[0] === NAUTILUS_MARKER ? lines.slice(2) : lines
}

// File managers copy a file's name, path or file:// address as text alongside it; copied cells
// or rich text add a picture of real text, which then wins.
const isFileListingText = (text: string, files: readonly File[]) => {
  const names = new Set(files.map((file) => file.name))
  return listingLinesOf(text).every(
    (line) => line.startsWith("file://") || names.has(lastPathSegment(line))
  )
}

// The files a paste carries, or none when its text should be pasted instead.
const pastedFilesOf = (data: DataTransfer | null | undefined) => {
  const files = clipboardFilesOf(data)
  if (files.length === 0) return []
  const text = data?.getData("text/plain") ?? ""
  return isFileListingText(text, files) ? files : []
}

const startAndInsert = (
  view: EditorView,
  bridge: FileBridge,
  files: File[],
  preferred?: FileBlockKind,
  pos?: number
) => {
  const uploads = bridge.startUploads(files, preferred)
  const command =
    pos === undefined
      ? insertFileBlocks(uploads)
      : insertFileBlocksAt(pos, uploads)
  return command(view.state, view.dispatch)
}

const pickRequestOf = (tr: Transaction) => {
  const kind: unknown = tr.getMeta(FILE_PICK_META)
  return kind === "image" || kind === "file" ? kind : null
}

const handleFilePickRequest = (
  view: EditorView,
  tr: Transaction,
  bridge: FileBridge
) => {
  const kind = pickRequestOf(tr)
  if (!kind) return false
  bridge.pickFiles(kind, (files) => {
    if (view.isDestroyed || files.length === 0) return
    if (!canInsertFileBlocks(view.state)) return
    startAndInsert(view, bridge, files, kind)
  })
  return true
}

// Moves blocks whose upload had to start over under a new id onto that id.
const replaceFileId = (state: EditorState, from: string, to: string) => {
  const tr = state.tr
  state.doc.descendants((node, pos) => {
    if (
      (node.type === nodes.image || node.type === nodes.file) &&
      node.attrs.fileId === from
    ) {
      tr.setNodeAttribute(pos, "fileId", to)
    }
    return !node.isTextblock
  })
  return tr.docChanged ? tr : null
}

const fileIdsOf = (doc: Node) => {
  const ids: string[] = []
  doc.descendants((node) => {
    if (node.type === nodes.image || node.type === nodes.file) {
      const fileId: unknown = node.attrs.fileId
      if (typeof fileId === "string" && fileId) ids.push(fileId)
    }
    return !node.isTextblock
  })
  return ids
}

// Long enough for Undo to bring a deleted block back before its upload is dropped.
const REMOVED_UPLOAD_GRACE_MS = 10_000

// However a block leaves (Backspace, cut, its Remove button), an upload nothing shows anymore
// is canceled and its local copy released.
const cancelRemovedUploads = (bridge: FileBridge, view: EditorView) => {
  let present = new Set(fileIdsOf(view.state.doc))
  const removed = new Map<string, ReturnType<typeof setTimeout>>()

  const cancelIfStillGone = (fileId: string) => {
    removed.delete(fileId)
    if (!view.isDestroyed && fileIdsOf(view.state.doc).includes(fileId)) return
    bridge.clearUpload(fileId)
  }

  return {
    update: (current: EditorView, previous: EditorState) => {
      if (current.state.doc === previous.doc) return
      const next = new Set(fileIdsOf(current.state.doc))
      // A block Undo brought back drops its pending cancel, so removing it again gets the full grace.
      for (const fileId of next) {
        const timer = removed.get(fileId)
        if (timer === undefined) continue
        clearTimeout(timer)
        removed.delete(fileId)
      }
      for (const fileId of present) {
        if (next.has(fileId)) continue
        removed.set(
          fileId,
          setTimeout(() => cancelIfStillGone(fileId), REMOVED_UPLOAD_GRACE_MS)
        )
      }
      present = next
    },
    // Undo history goes with the editor, so a block removed before it closed can't come back.
    destroy: () => {
      for (const [fileId, timer] of removed) {
        clearTimeout(timer)
        if (!present.has(fileId)) bridge.clearUpload(fileId)
      }
      removed.clear()
    },
  }
}

const fileDropPlugin = (bridge: FileBridge) =>
  new Plugin({
    view: (view) => cancelRemovedUploads(bridge, view),
    props: {
      handlePaste(view, event) {
        const files = pastedFilesOf(event.clipboardData)
        if (files.length === 0) return false
        if (!canInsertFileBlocks(view.state)) return false
        event.preventDefault()
        return startAndInsert(view, bridge, files)
      },
      handleDrop(view, event) {
        const files = filesOf(event.dataTransfer?.files)
        if (files.length === 0) return false
        const target = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        })
        const pos = target?.pos ?? view.state.selection.from
        const probe = insertFileBlocksAt(pos, [{ fileId: "", kind: "file" }])(
          view.state
        )
        if (!probe) return false
        event.preventDefault()
        return startAndInsert(view, bridge, files, undefined, pos)
      },
    },
  })

export {
  cancelRemovedUploads,
  FILE_PICK_META,
  fileDropPlugin,
  fileIdsOf,
  REMOVED_UPLOAD_GRACE_MS,
  handleFilePickRequest,
  insertFileBlocks,
  insertFileBlocksAt,
  pastedFilesOf,
  replaceFileId,
  startAndInsert,
}

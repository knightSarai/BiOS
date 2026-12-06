import type { Node } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import type { EditorView } from "prosemirror-view"
import { describe, expect, it, vi } from "vitest"
import {
  blockNames,
  createView,
  doc,
  p,
  pressKey,
  typeText,
  type TestView,
} from "./editor-test-utils"
import { editorUiPlugin, readUi } from "./editor-ui"
import type { FileBlockKind, FileBridge } from "./file-bridge"
import {
  FILE_PICK_META,
  fileDropPlugin,
  handleFilePickRequest,
  replaceFileId,
} from "./file-drop-plugin"
import { editorBaseKeymap } from "./keymap"
import { schema } from "./schema"

const png = (name = "photo.png") =>
  new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" })
const svg = () => new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" })
const pdf = () => new File(["%PDF"], "spec.pdf", { type: "application/pdf" })

const fakeBridge = () => {
  let counter = 0
  const picks: Array<{
    kind: FileBlockKind
    onPicked: (files: File[]) => void
  }> = []
  const bridge = {
    observe: () => () => {},
    startUploads: vi.fn((files: File[], preferred?: FileBlockKind) =>
      files.map((file) => ({
        fileId: `f-${++counter}`,
        kind:
          preferred !== "file" &&
          ["image/png", "image/jpeg"].includes(file.type)
            ? ("image" as const)
            : ("file" as const),
      }))
    ),
    pickFiles: vi.fn(
      (kind: FileBlockKind, onPicked: (files: File[]) => void) => {
        picks.push({ kind, onPicked })
      }
    ),
    clearUpload: vi.fn(),
    onFileIdChange: () => () => {},
  } satisfies FileBridge
  return { bridge, picks }
}

const fileBlocks = (node: Node) => {
  const found: Array<{ type: string; fileId: unknown }> = []
  node.descendants((child) => {
    if (child.type.name === "image" || child.type.name === "file") {
      found.push({ type: child.type.name, fileId: child.attrs.fileId })
    }
  })
  return found
}

const pasteEvent = (
  files: File[],
  text = "",
  items: Array<{ kind: string; getAsFile: () => File | null }> = []
) => {
  const preventDefault = vi.fn()
  const event = {
    clipboardData: {
      files,
      items,
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
    preventDefault,
  } as unknown as ClipboardEvent
  return Object.assign(event, { prevented: preventDefault })
}

const dropEvent = (files: File[]) => {
  const preventDefault = vi.fn()
  const event = {
    dataTransfer: { files },
    clientX: 10,
    clientY: 20,
    preventDefault,
  } as unknown as DragEvent
  return Object.assign(event, { prevented: preventDefault })
}

const withDropTarget = (view: TestView, pos: number) =>
  Object.assign(view, {
    posAtCoords: () => ({ pos, inside: -1 }),
  }) as TestView & Pick<EditorView, "posAtCoords">

describe("file paste", () => {
  it("inserts an image block for a pasted image and a file block for the rest", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p("Before")), "Before", [plugin])
    const event = pasteEvent([png(), pdf(), svg()])

    const handled = plugin.props.handlePaste?.call(
      plugin,
      view,
      event,
      schema.nodes.doc.create().slice(0)
    )

    expect(handled).toBe(true)
    expect(event.prevented).toHaveBeenCalled()
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "image", fileId: "f-1" },
      { type: "file", fileId: "f-2" },
      { type: "file", fileId: "f-3" },
    ])
    expect(blockNames(view.state.doc)).toEqual([
      "title",
      "paragraph",
      "image",
      "file",
      "file",
      "paragraph",
    ])
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph")
  })

  it("replaces an empty paragraph with the pasted blocks", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p()), 8, [plugin])
    plugin.props.handlePaste?.call(
      plugin,
      view,
      pasteEvent([png()]),
      schema.nodes.doc.create().slice(0)
    )
    expect(blockNames(view.state.doc)).toEqual(["title", "image", "paragraph"])
  })

  it("leaves pastes with text or without files to the editor", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p("Body")), "Body", [plugin])
    const slice = schema.nodes.doc.create().slice(0)
    expect(
      plugin.props.handlePaste?.call(plugin, view, pasteEvent([]), slice)
    ).toBe(false)
    expect(
      plugin.props.handlePaste?.call(
        plugin,
        view,
        pasteEvent([png()], "A1\tB1"),
        slice
      )
    ).toBe(false)
    expect(bridge.startUploads).not.toHaveBeenCalled()
  })

  it.each([
    ["the file's name", "photo.png"],
    ["the file's path", "/home/me/Pictures/photo.png"],
    ["a file:// address", "file:///home/me/Pictures/photo.png"],
    [
      "a Nautilus listing",
      "x-special/nautilus-clipboard\ncopy\nfile:///home/me/Pictures/photo.png\n",
    ],
  ])("uploads a file copied in a file manager, with %s as text", (_, text) => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p()), 8, [plugin])
    const event = pasteEvent([png()], text)
    expect(
      plugin.props.handlePaste?.call(
        plugin,
        view,
        event,
        schema.nodes.doc.create().slice(0)
      )
    ).toBe(true)
    expect(event.prevented).toHaveBeenCalled()
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "image", fileId: "f-1" },
    ])
  })

  it("lets copied text win over the picture that comes with it", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p()), 8, [plugin])
    const slice = schema.nodes.doc.create().slice(0)
    for (const text of [
      "Quarterly plan\nphoto.png",
      "photo.png is great",
      "image.png",
    ]) {
      expect(
        plugin.props.handlePaste?.call(
          plugin,
          view,
          pasteEvent([png()], text),
          slice
        )
      ).toBe(false)
    }
    expect(bridge.startUploads).not.toHaveBeenCalled()
  })

  it("reads pasted files from the clipboard's items when its file list is empty", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p()), 8, [plugin])
    const image = png("screenshot.png")
    const event = pasteEvent([], "", [
      { kind: "string", getAsFile: () => null },
      { kind: "file", getAsFile: () => image },
      { kind: "file", getAsFile: () => null },
    ])
    expect(
      plugin.props.handlePaste?.call(
        plugin,
        view,
        event,
        schema.nodes.doc.create().slice(0)
      )
    ).toBe(true)
    expect(bridge.startUploads).toHaveBeenCalledWith([image], undefined)
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "image", fileId: "f-1" },
    ])
  })

  it("does not start uploads for a paste into the title", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = createView(doc(p("Body")), 2, [plugin])
    expect(
      plugin.props.handlePaste?.call(
        plugin,
        view,
        pasteEvent([png()]),
        schema.nodes.doc.create().slice(0)
      )
    ).toBe(false)
    expect(bridge.startUploads).not.toHaveBeenCalled()
  })
})

describe("file drop", () => {
  it("inserts the dropped files after the block under the pointer", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const body = doc(p("First"), p("Second"))
    const view = withDropTarget(createView(body, "First", [plugin]), 9)
    const event = dropEvent([pdf(), png()])

    const handled = plugin.props.handleDrop?.call(
      plugin,
      view,
      event,
      schema.nodes.doc.create().slice(0),
      false
    )

    expect(handled).toBe(true)
    expect(event.prevented).toHaveBeenCalled()
    expect(blockNames(view.state.doc)).toEqual([
      "title",
      "paragraph",
      "file",
      "image",
      "paragraph",
      "paragraph",
    ])
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "file", fileId: "f-1" },
      { type: "image", fileId: "f-2" },
    ])
  })

  it("ignores drops without files", () => {
    const { bridge } = fakeBridge()
    const plugin = fileDropPlugin(bridge)
    const view = withDropTarget(createView(doc(p("Body")), "Body", [plugin]), 9)
    expect(
      plugin.props.handleDrop?.call(
        plugin,
        view,
        dropEvent([]),
        schema.nodes.doc.create().slice(0),
        true
      )
    ).toBe(false)
    expect(bridge.startUploads).not.toHaveBeenCalled()
  })
})

const slashView = () =>
  createView(doc(p()), 8, [editorUiPlugin, editorBaseKeymap])

const runSlashCommand = (view: TestView, command: string) => {
  const dispatched: Transaction[] = []
  const dispatch = view.dispatch.bind(view)
  view.dispatch = (tr: Transaction) => {
    dispatched.push(tr)
    dispatch(tr)
  }
  typeText(view, command)
  pressKey(view, "Enter")
  return dispatched.at(-1)
}

describe("/image and /file", () => {
  it.each([
    ["/image", "image"],
    ["/file", "file"],
  ] as const)(
    "%s removes the command, closes the menu and asks for a %s",
    (command, kind) => {
      const view = slashView()
      const tr = runSlashCommand(view, command)
      expect(tr?.getMeta(FILE_PICK_META)).toBe(kind)
      expect(readUi(view.state).slash).toBeNull()
      expect(view.state.doc.child(1).textContent).toBe("")
      expect(fileBlocks(view.state.doc)).toEqual([])
    }
  )

  it("inserts the picked files where the command was typed", () => {
    const { bridge, picks } = fakeBridge()
    const view = slashView()
    const tr = runSlashCommand(view, "/image")
    if (!tr) throw new Error("expected a transaction")

    expect(handleFilePickRequest(view, tr, bridge)).toBe(true)
    expect(picks.map((pick) => pick.kind)).toEqual(["image"])
    picks[0]?.onPicked([png(), png("second.png")])

    expect(bridge.startUploads).toHaveBeenCalledWith(
      [expect.any(File), expect.any(File)],
      "image"
    )
    expect(blockNames(view.state.doc)).toEqual([
      "title",
      "image",
      "image",
      "paragraph",
    ])
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "image", fileId: "f-1" },
      { type: "image", fileId: "f-2" },
    ])
  })

  it("keeps an image picked through /file as a file block", () => {
    const { bridge, picks } = fakeBridge()
    const view = slashView()
    const tr = runSlashCommand(view, "/file")
    if (!tr) throw new Error("expected a transaction")
    handleFilePickRequest(view, tr, bridge)
    picks[0]?.onPicked([png()])
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "file", fileId: "f-1" },
    ])
  })

  it("does nothing when the picker closes empty", () => {
    const { bridge, picks } = fakeBridge()
    const view = slashView()
    const tr = runSlashCommand(view, "/file")
    if (!tr) throw new Error("expected a transaction")
    handleFilePickRequest(view, tr, bridge)
    picks[0]?.onPicked([])
    expect(bridge.startUploads).not.toHaveBeenCalled()
    expect(blockNames(view.state.doc)).toEqual(["title", "paragraph"])
  })

  it("ignores transactions that ask for no picker", () => {
    const { bridge } = fakeBridge()
    const view = slashView()
    expect(handleFilePickRequest(view, view.state.tr, bridge)).toBe(false)
    expect(bridge.pickFiles).not.toHaveBeenCalled()
  })
})

describe("replaceFileId", () => {
  it("moves every block on the old id to the new one", () => {
    const body = doc(
      schema.nodes.image.create({ id: "b-1", fileId: "old" }),
      schema.nodes.file.create({ id: "b-2", fileId: "other" })
    )
    const view = createView(body, 1)
    const tr = replaceFileId(view.state, "old", "new")
    if (!tr) throw new Error("expected a change")
    view.dispatch(tr)
    expect(fileBlocks(view.state.doc)).toEqual([
      { type: "image", fileId: "new" },
      { type: "file", fileId: "other" },
    ])
    expect(replaceFileId(view.state, "missing", "x")).toBeNull()
  })
})

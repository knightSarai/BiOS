import {
  copyDrawing,
  drawingOf,
  drawingsOf,
  readShapes,
  restoreDrawing,
} from "@knight-os/drawing"
import { chainCommands } from "prosemirror-commands"
import { dropCursor } from "prosemirror-dropcursor"
import { gapCursor } from "prosemirror-gapcursor"
import { keymap } from "prosemirror-keymap"
import {
  EditorState,
  TextSelection,
  type Command,
  type Plugin,
  type Transaction,
} from "prosemirror-state"
import { EditorView } from "prosemirror-view"
import {
  initProseMirrorDoc,
  ySyncPlugin,
  ySyncPluginKey,
  yUndoPlugin,
  yUndoPluginKey,
} from "y-prosemirror"
import * as Y from "yjs"
import type { ContentOwner } from "@knight-os/data/schema"
import { blockIdsPlugin } from "./block-ids"
import { diagramPreviewsOf, pruneDiagramPreviews } from "./diagram-previews"
import { registerActiveProvider } from "./active-providers"
import { DOCUMENT_FRAGMENT, seedDocument } from "./document-content"
import {
  createHttpContentProvider,
  type HttpContentProvider,
  type HttpContentProviderOptions,
} from "./http-content-provider"
import {
  DRAWING_CREATED_META,
  drawingIdsPlugin,
  onSelectedDrawing,
  withDrawingSnapshots,
} from "./drawing-ids"
import type { DrawingPreviews } from "./drawing-view"
import type { FileBridge } from "./file-bridge"
import {
  fileDropPlugin,
  handleFilePickRequest,
  replaceFileId,
} from "./file-drop-plugin"
import {
  createEditorUiPlugin,
  editorUiPlugin,
  readUi,
  setFlashPos,
  slashItems,
} from "./editor-ui"
import { editorInputRules } from "./input-rules"
import { editorBaseKeymap, editorKeymap } from "./keymap"
import type { ActivityBridge } from "./activity-bridge"
import type { MentionBridge } from "./mention-bridge"
import { mentionPlugin } from "./mention-plugin"
import {
  ACTIVITY_CREATION_META,
  createActivitiesCommand,
  onSelectedActivity,
} from "./activity-commands"
import { trackActivityUndo } from "./activity-undo"
import { mermaidEditingPlugin } from "./mermaid-view"
import {
  applyPreviewTransaction,
  previewStateOf,
} from "./newer-version-preview"
import { createNodeViews } from "./node-views"
import { schema } from "./schema"
import { titleAccessoryPlugin } from "./title-accessory"

const PRUNE_DELAY_MS = 500
const BLOCK_FLASH_MS = 1600

type EditorHeight = "page" | "fit" | "draft"

// A page leaves room to scroll past the end; a body that has content below it (an activity's
// sub-activities) fits its text instead; a draft inside a form stays compact and scrolls.
const heightClassNames: Record<EditorHeight, string> = {
  page: "min-h-[60vh] pb-[40vh] text-base leading-6",
  fit: "min-h-24 pb-4 text-base leading-6",
  draft: "min-h-16 max-h-[40vh] overflow-y-auto pb-1 text-sm leading-normal",
}

const editorClassName = [
  "focus-visible:outline-none",
  "[&_[data-placeholder]]:before:pointer-events-none [&_[data-placeholder]]:before:float-start [&_[data-placeholder]]:before:h-0",
  "[&_[data-placeholder]]:before:text-muted-foreground/70 [&_[data-placeholder]]:before:content-[attr(data-placeholder)]",
  "[&_.ProseMirror-selectednode]:rounded-sm [&_.ProseMirror-selectednode]:bg-selection [&_.ProseMirror-selectednode]:outline-ring/60",
].join(" ")

// What every live editor shares, whether its body comes from the server or is a local draft.
type EditorViewOptions = {
  element: HTMLElement
  slashMenuId: string
  titleAccessory: HTMLElement | null
  onRequestLink: () => void
  activities: ActivityBridge
  mentions?: MentionBridge
  files?: FileBridge
  onOpenDrawing: (drawingId: string, ydoc: Y.Doc) => void
  onState: (snapshot: { view: EditorView; state: EditorState } | null) => void
  height: EditorHeight
}

type MountEditorOptions = EditorViewOptions & {
  workspace: string
  owner: ContentOwner
  focusBlockId?: string
  onError: (message: string) => void
  // The server rewrote what it derives from the body (title, excerpt, mentions).
  onDerivedChange?: () => void
  onNewerVersion?: () => void
  createProvider?: (options: HttpContentProviderOptions) => HttpContentProvider
}

const editorAttributes = (
  state: EditorState,
  slashMenuId: string,
  height: EditorHeight,
  label: string
) => {
  const base = {
    class: `${heightClassNames[height]} ${editorClassName}`,
    "aria-label": label,
    "aria-multiline": "true",
    role: "textbox",
    spellcheck: "true",
  }
  const { slash } = readUi(state)
  if (!slash) return base
  const active = slashItems(slash)[slash.index]
  return {
    ...base,
    "aria-controls": slashMenuId,
    "aria-activedescendant": active ? `${slashMenuId}-${active.kind}` : "",
  }
}

const findBlockPos = (view: EditorView, blockId: string) => {
  const found: number[] = []
  view.state.doc.descendants((node, pos) => {
    if (found.length > 0) return false
    if (node.attrs.id === blockId) found.push(pos)
    return !node.isTextblock
  })
  return found[0] ?? null
}

const scrollToBlock = (view: EditorView, blockId: string) => {
  const target = findBlockPos(view, blockId)
  if (target === null) return false
  const dom = view.nodeDOM(target)
  if (dom instanceof HTMLElement) dom.scrollIntoView({ block: "center" })
  const selection = TextSelection.near(view.state.doc.resolve(target + 1))
  view.dispatch(view.state.tr.setSelection(selection))
  setFlashPos(view, target)
  setTimeout(() => {
    if (!view.isDestroyed) setFlashPos(view, null)
  }, BLOCK_FLASH_MS)
  return true
}

const isUndoOrRedo = (tr: Transaction) => {
  const meta = tr.getMeta(ySyncPluginKey) as
    { isUndoRedoOperation?: boolean } | undefined
  return meta?.isUndoRedoOperation === true
}

const drawingPreviewsOf = (
  ydoc: Y.Doc,
  open: (drawingId: string) => void
): DrawingPreviews => ({
  read: (drawingId) => readShapes(drawingOf(ydoc, drawingId)),
  observe: (drawingId, onChange) => {
    const drawings = drawingsOf(ydoc)
    const onEvents = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      const touched = events.some((event) =>
        event.target === drawings
          ? event.changes.keys.has(drawingId)
          : event.path[0] === drawingId
      )
      if (touched) onChange()
    }
    drawings.observeDeep(onEvents)
    return () => drawings.unobserveDeep(onEvents)
  },
  open,
})

// Only the bound editor rewrites ids; a preview never writes to the doc.
const trackFileIds = (
  files: FileBridge | undefined,
  currentView: () => EditorView | null
) =>
  files?.onFileIdChange((from, to) => {
    const view = currentView()
    if (!view || view.isDestroyed || !view.editable) return
    const tr = replaceFileId(view.state, from, to)
    if (tr) view.dispatch(tr.setMeta("addToHistory", false))
  }) ?? (() => {})

type BindEditorOptions = EditorViewOptions & {
  ydoc: Y.Doc
  diagramPreviews: ReturnType<typeof diagramPreviewsOf>
  label: string
  placeholder?: string
  // Mod-Enter, unless an activity chip is selected, which it marks done instead.
  onSubmit?: () => void
  plugins?: readonly Plugin[]
  isDisposed: () => boolean
  onDocChanged: () => void
}

// Binds a ProseMirror view to the doc's content fragment with every editing plugin.
const bindEditorView = (options: BindEditorOptions) => {
  const { ydoc, activities } = options
  const openDrawing = (drawingId: string) =>
    options.onOpenDrawing(drawingId, ydoc)
  seedDocument(ydoc)
  const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
  const { doc, mapping } = initProseMirrorDoc(fragment, schema)
  const toggleSelected = onSelectedActivity(activities.toggleDone)
  const onSubmit = options.onSubmit
  const submit: Command = () => {
    onSubmit?.()
    return onSubmit !== undefined
  }

  const state = EditorState.create({
    schema,
    doc,
    plugins: [
      ...(options.plugins ?? []),
      options.placeholder === undefined
        ? editorUiPlugin
        : createEditorUiPlugin(options.placeholder),
      ...(options.mentions ? [mentionPlugin(options.mentions)] : []),
      ...(options.files ? [fileDropPlugin(options.files)] : []),
      keymap({
        "Mod-k": () => {
          options.onRequestLink()
          return true
        },
        ...(activities.create
          ? { "Mod-Shift-o": createActivitiesCommand(activities.create) }
          : {}),
        Enter: chainCommands(
          onSelectedActivity(activities.open),
          onSelectedDrawing(openDrawing)
        ),
        "Mod-Enter": chainCommands(toggleSelected, submit),
      }),
      editorInputRules,
      editorKeymap,
      editorBaseKeymap,
      ySyncPlugin(fragment, { mapping }),
      yUndoPlugin(),
      dropCursor({ color: "var(--color-accent-text)", width: 2 }),
      gapCursor(),
      blockIdsPlugin,
      mermaidEditingPlugin,
      drawingIdsPlugin({
        has: (drawingId) => drawingOf(ydoc, drawingId) !== undefined,
        copy: (fromId, toId) => copyDrawing(ydoc, fromId, toId),
        restore: (drawingId, snapshot) =>
          restoreDrawing(ydoc, drawingId, snapshot),
      }),
      ...(options.titleAccessory
        ? [titleAccessoryPlugin(options.titleAccessory)]
        : []),
    ],
  })
  const undoManager = yUndoPluginKey.getState(state)?.undoManager
  const undoTracking = undoManager ? trackActivityUndo(undoManager) : null

  const editor: EditorView = new EditorView(options.element, {
    state,
    nodeViews: createNodeViews(
      activities,
      {
        diagramPreviews: options.diagramPreviews,
        drawingPreviews: drawingPreviewsOf(ydoc, openDrawing),
      },
      options.mentions,
      options.files
    ),
    attributes: (state) =>
      editorAttributes(
        state,
        options.slashMenuId,
        options.height,
        options.label
      ),
    transformCopied: (slice) =>
      withDrawingSnapshots(slice, (drawingId) =>
        JSON.stringify(readShapes(drawingOf(ydoc, drawingId)))
      ),
    dispatchTransaction(tr) {
      if (options.isDisposed()) return
      const createdIds = tr.getMeta(ACTIVITY_CREATION_META) as
        string[] | undefined
      if (createdIds) undoTracking?.startCreation()
      const next = editor.state.apply(tr)
      editor.updateState(next)
      if (createdIds) undoTracking?.finishCreation(createdIds)
      const reversed =
        tr.docChanged && isUndoOrRedo(tr) ? undoTracking?.reversed() : null
      if (reversed?.direction === "undo") {
        activities.discard(reversed.activityIds)
      } else if (reversed?.direction === "redo") {
        activities.restore(reversed.activityIds)
      }
      options.onState({ view: editor, state: next })
      if (tr.docChanged) options.onDocChanged()
      const createdDrawing: unknown = tr.getMeta(DRAWING_CREATED_META)
      if (typeof createdDrawing === "string") openDrawing(createdDrawing)
      if (options.files) handleFilePickRequest(editor, tr, options.files)
    },
  })

  pruneDiagramPreviews(options.diagramPreviews, editor.state.doc)
  options.onState({ view: editor, state: editor.state })

  return {
    view: editor,
    destroy: () => {
      editor.destroy()
      undoTracking?.destroy()
    },
  }
}

type BoundEditor = ReturnType<typeof bindEditorView>

// Each mounted editor gets its own Y.Doc, loaded from the server and kept in sync with it;
// edits made offline wait in memory and go out on reconnect.
const mountEditor = (options: MountEditorOptions) => {
  let view: EditorView | null = null
  let bound: BoundEditor | null = null
  const ydoc = new Y.Doc()
  const diagramPreviews = diagramPreviewsOf(ydoc)
  let stopPreviewRefresh = () => {}
  let disposed = false
  let pruneTimer: ReturnType<typeof setTimeout> | undefined

  const schedulePrune = () => {
    clearTimeout(pruneTimer)
    pruneTimer = setTimeout(() => {
      if (view && !view.isDestroyed && !provider.isNewerVersion()) {
        pruneDiagramPreviews(diagramPreviews, view.state.doc)
      }
    }, PRUNE_DELAY_MS)
  }

  const releaseView = () => {
    clearTimeout(pruneTimer)
    if (bound) bound.destroy()
    else view?.destroy()
    bound = null
    view = null
  }

  const stopFileIdTracking = trackFileIds(options.files, () => view)

  // A body written by a newer version of the app is shown from a copy, with nothing bound to
  // the live doc, so it is never rewritten or sent back.
  const openPreview = () => {
    if (disposed) return
    releaseView()
    const plugins = [
      editorUiPlugin,
      ...(options.titleAccessory
        ? [titleAccessoryPlugin(options.titleAccessory)]
        : []),
    ]
    const editor: EditorView = new EditorView(options.element, {
      state: previewStateOf(ydoc, plugins),
      editable: () => false,
      nodeViews: createNodeViews(
        options.activities,
        {
          diagramPreviews,
          drawingPreviews: drawingPreviewsOf(ydoc, () => undefined),
        },
        options.mentions,
        options.files
      ),
      attributes: (state) =>
        editorAttributes(
          state,
          options.slashMenuId,
          options.height,
          "Document"
        ),
      dispatchTransaction(tr) {
        if (disposed) return
        const next = applyPreviewTransaction(editor.state, tr)
        if (!next) return
        editor.updateState(next)
        options.onState({ view: editor, state: next })
      },
    })
    const refresh = () => {
      if (editor.isDestroyed) return
      editor.updateState(previewStateOf(ydoc, plugins))
      options.onState({ view: editor, state: editor.state })
    }
    stopPreviewRefresh()
    ydoc.on("update", refresh)
    stopPreviewRefresh = () => ydoc.off("update", refresh)
    view = editor
    options.onState({ view: editor, state: editor.state })
    if (options.focusBlockId) scrollToBlock(editor, options.focusBlockId)
  }

  const provider = (options.createProvider ?? createHttpContentProvider)({
    ydoc,
    workspace: options.workspace,
    owner: options.owner,
    onError: options.onError,
    onDerivedChange: () => options.onDerivedChange?.(),
    // Fires before the newer update reaches the doc, so the bound editor lets go of it first.
    onNewerVersion: () => {
      if (view) openPreview()
      options.onNewerVersion?.()
    },
  })
  const unregister = registerActiveProvider(options.owner, provider)

  const open = () => {
    if (disposed) return
    if (provider.isNewerVersion()) {
      openPreview()
      return
    }
    bound = bindEditorView({
      ...options,
      ydoc,
      diagramPreviews,
      label: "Document",
      isDisposed: () => disposed,
      onDocChanged: schedulePrune,
    })
    const editor = bound.view
    view = editor

    const scrolled = options.focusBlockId
      ? scrollToBlock(editor, options.focusBlockId)
      : false
    if (!scrolled && editor.state.doc.child(0).content.size === 0) {
      editor.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1))
      )
      editor.focus()
    }
  }

  // The provider reports a failed load itself.
  void provider.whenLoaded.then(open, () => undefined)

  return () => {
    disposed = true
    stopFileIdTracking()
    stopPreviewRefresh()
    releaseView()
    options.onState(null)
    unregister()
    provider.destroy()
    ydoc.destroy()
  }
}

export { bindEditorView, mountEditor, PRUNE_DELAY_MS, trackFileIds }
export type { EditorHeight, EditorViewOptions, MountEditorOptions }

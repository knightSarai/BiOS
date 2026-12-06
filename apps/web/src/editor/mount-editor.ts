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
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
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
import { editorUiPlugin, readUi, setFlashPos, slashItems } from "./editor-ui"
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
import { applyPreviewTransaction, previewStateOf } from "./newer-version-preview"
import { createNodeViews } from "./node-views"
import { schema } from "./schema"
import { titleAccessoryPlugin } from "./title-accessory"

const PRUNE_DELAY_MS = 500
const BLOCK_FLASH_MS = 1600

type EditorHeight = "page" | "fit"

// A page leaves room to scroll past the end; a body that has content below it (an activity's
// sub-activities) fits its text instead.
const heightClassNames: Record<EditorHeight, string> = {
  page: "min-h-[60vh] pb-[40vh]",
  fit: "min-h-24 pb-4",
}

const editorClassName = [
  "text-base leading-6 focus-visible:outline-none",
  "[&_[data-placeholder]]:before:pointer-events-none [&_[data-placeholder]]:before:float-start [&_[data-placeholder]]:before:h-0",
  "[&_[data-placeholder]]:before:text-muted-foreground/70 [&_[data-placeholder]]:before:content-[attr(data-placeholder)]",
  "[&_.ProseMirror-selectednode]:rounded-sm [&_.ProseMirror-selectednode]:bg-selection [&_.ProseMirror-selectednode]:outline-ring/60",
].join(" ")

type MountEditorOptions = {
  element: HTMLElement
  workspace: string
  owner: ContentOwner
  focusBlockId?: string
  slashMenuId: string
  titleAccessory: HTMLElement | null
  onRequestLink: () => void
  activities: ActivityBridge
  mentions?: MentionBridge
  onOpenDrawing: (drawingId: string, ydoc: Y.Doc) => void
  onError: (message: string) => void
  onState: (snapshot: { view: EditorView; state: EditorState } | null) => void
  // The server rewrote what it derives from the body (title, excerpt, mentions).
  onDerivedChange?: () => void
  onNewerVersion?: () => void
  height: EditorHeight
  createProvider?: (options: HttpContentProviderOptions) => HttpContentProvider
}

const editorAttributes = (
  state: EditorState,
  slashMenuId: string,
  height: EditorHeight
) => {
  const base = {
    class: `${heightClassNames[height]} ${editorClassName}`,
    "aria-label": "Document",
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

// Each mounted editor gets its own Y.Doc, loaded from the server and kept in sync with it;
// edits made offline wait in memory and go out on reconnect.
const mountEditor = (options: MountEditorOptions) => {
  let view: EditorView | null = null
  const ydoc = new Y.Doc()
  const diagramPreviews = diagramPreviewsOf(ydoc)
  let stopUndoTracking = () => {}
  let stopPreviewRefresh = () => {}
  let disposed = false
  let pruneTimer: ReturnType<typeof setTimeout> | undefined

  const openDrawing = (drawingId: string) =>
    options.onOpenDrawing(drawingId, ydoc)

  const schedulePrune = () => {
    clearTimeout(pruneTimer)
    pruneTimer = setTimeout(() => {
      if (view && !view.isDestroyed && !provider.isNewerVersion()) {
        pruneDiagramPreviews(diagramPreviews, view.state.doc)
      }
    }, PRUNE_DELAY_MS)
  }

  const drawingPreviewsOf = (open: (drawingId: string) => void): DrawingPreviews => ({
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

  const releaseView = () => {
    clearTimeout(pruneTimer)
    view?.destroy()
    view = null
    stopUndoTracking()
    stopUndoTracking = () => {}
  }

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
        { diagramPreviews, drawingPreviews: drawingPreviewsOf(() => undefined) },
        options.mentions
      ),
      attributes: (state) =>
        editorAttributes(state, options.slashMenuId, options.height),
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
    seedDocument(ydoc)
    const fragment = ydoc.getXmlFragment(DOCUMENT_FRAGMENT)
    const drawingPreviews = drawingPreviewsOf(openDrawing)
    const { doc, mapping } = initProseMirrorDoc(fragment, schema)

    const state = EditorState.create({
      schema,
      doc,
      plugins: [
        editorUiPlugin,
        ...(options.mentions ? [mentionPlugin(options.mentions)] : []),
        keymap({
          "Mod-k": () => {
            options.onRequestLink()
            return true
          },
          "Mod-Shift-o": createActivitiesCommand(options.activities.create),
          Enter: chainCommands(
            onSelectedActivity(options.activities.open),
            onSelectedDrawing(openDrawing)
          ),
          "Mod-Enter": onSelectedActivity(options.activities.toggleDone),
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
    stopUndoTracking = () => undoTracking?.destroy()

    const editor: EditorView = new EditorView(options.element, {
      state,
      nodeViews: createNodeViews(
        options.activities,
        { diagramPreviews, drawingPreviews },
        options.mentions
      ),
      attributes: (state) =>
        editorAttributes(state, options.slashMenuId, options.height),
      transformCopied: (slice) =>
        withDrawingSnapshots(slice, (drawingId) =>
          JSON.stringify(readShapes(drawingOf(ydoc, drawingId)))
        ),
      dispatchTransaction(tr) {
        if (disposed) return
        const createdIds = tr.getMeta(ACTIVITY_CREATION_META) as
          string[] | undefined
        if (createdIds) undoTracking?.startCreation()
        const next = editor.state.apply(tr)
        editor.updateState(next)
        if (createdIds) undoTracking?.finishCreation(createdIds)
        const reversed =
          tr.docChanged && isUndoOrRedo(tr) ? undoTracking?.reversed() : null
        if (reversed?.direction === "undo") {
          options.activities.discard(reversed.activityIds)
        } else if (reversed?.direction === "redo") {
          options.activities.restore(reversed.activityIds)
        }
        options.onState({ view: editor, state: next })
        if (tr.docChanged) schedulePrune()
        const createdDrawing: unknown = tr.getMeta(DRAWING_CREATED_META)
        if (typeof createdDrawing === "string") openDrawing(createdDrawing)
      },
    })

    view = editor
    pruneDiagramPreviews(diagramPreviews, editor.state.doc)
    options.onState({ view: editor, state: editor.state })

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
    stopPreviewRefresh()
    releaseView()
    options.onState(null)
    unregister()
    provider.destroy()
    ydoc.destroy()
  }
}

export { mountEditor }
export type { EditorHeight, MountEditorOptions }

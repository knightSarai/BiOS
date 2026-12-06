import type { Node } from "prosemirror-model"
import { NodeSelection } from "prosemirror-state"
import type { EditorView, NodeView } from "prosemirror-view"
import {
  formatFileSize,
  isPreviewableImageSize,
  thumbhashToDataUrl,
} from "@/files/image-meta"
import type { FileBlockState, FileBridge } from "./file-bridge"

type GetPos = () => number | undefined

const svgNamespace = "http://www.w3.org/2000/svg"

const ICONS = {
  paperclip:
    "m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551",
  download: "M12 15V3 M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5",
  open: "M15 3h6v6 M10 14 21 3 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  retry: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8 M21 3v5h-5",
  remove: "M18 6 6 18 M6 6l12 12",
} as const

const iconElement = (path: string, className: string) => {
  const svg = document.createElementNS(svgNamespace, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("class", className)
  const shape = document.createElementNS(svgNamespace, "path")
  shape.setAttribute("d", path)
  svg.append(shape)
  return svg
}

const actionClassName =
  "flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground max-md:size-9"

const actionLink = (path: string, label: string) => {
  const link = document.createElement("a")
  link.className = actionClassName
  link.target = "_blank"
  link.rel = "noopener noreferrer"
  link.setAttribute("aria-label", label)
  link.title = label
  link.append(iconElement(path, "size-4"))
  return link
}

const actionButton = (path: string, label: string, onClick: () => void) => {
  const button = document.createElement("button")
  button.type = "button"
  button.className = actionClassName
  button.setAttribute("aria-label", label)
  button.title = label
  button.append(iconElement(path, "size-4"))
  button.addEventListener("click", (event) => {
    event.preventDefault()
    onClick()
  })
  return button
}

const setLink = (link: HTMLAnchorElement, href: string | null) => {
  link.classList.toggle("hidden", href === null)
  if (href === null) link.removeAttribute("href")
  else link.href = href
}

const errorText = (state: FileBlockState) =>
  state.error ?? "The upload failed."

const statusLabel = (state: FileBlockState) => {
  if (state.status === "uploading") return `Uploading… ${state.progress}%`
  if (state.status === "pending") return "Uploading…"
  if (state.status === "loading") return "Loading…"
  if (state.status === "missing") return "This file is no longer available."
  if (state.status === "error") return errorText(state)
  return [
    state.sizeBytes === null ? null : formatFileSize(state.sizeBytes),
    state.mimeType || null,
  ]
    .filter(Boolean)
    .join(" · ")
}

const oversizedLabel = (state: FileBlockState) =>
  [
    state.filename,
    [
      state.width === null || state.height === null
        ? null
        : `${state.width} × ${state.height}`,
      state.sizeBytes === null ? null : formatFileSize(state.sizeBytes),
    ]
      .filter(Boolean)
      .join(" · "),
    "Image too large to preview inline",
  ]
    .filter(Boolean)
    .join("\n")

// Shared by both blocks: the caption, the remove action and keeping the editor out of controls.
abstract class FileBlockViewBase implements NodeView {
  abstract dom: HTMLElement
  protected caption: HTMLInputElement
  protected state: FileBlockState | null = null
  private unsubscribe: () => void = () => {}

  constructor(
    protected node: Node,
    protected readonly view: EditorView,
    protected readonly getPos: GetPos,
    protected readonly bridge: FileBridge
  ) {
    this.caption = document.createElement("input")
    this.caption.type = "text"
    this.caption.placeholder = "Add a caption"
    this.caption.setAttribute("aria-label", "Caption")
    this.caption.className =
      "w-full bg-transparent py-1 text-sm text-muted-foreground outline-none placeholder:text-muted-foreground/60 focus:text-foreground"
    this.caption.readOnly = !view.editable
    this.caption.addEventListener("change", () => this.commitCaption())
    this.caption.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault()
        this.commitCaption()
        this.selectBlock()
      }
    })
  }

  // Subclasses call this once their DOM exists, since the bridge may answer synchronously.
  protected start() {
    this.unsubscribe = this.subscribe()
    this.render()
  }

  protected get fileId() {
    return this.node.attrs.fileId as string | null
  }

  private subscribe() {
    const fileId = this.fileId
    this.state = null
    if (!fileId) return () => {}
    return this.bridge.observe(fileId, (state) => {
      this.state = state
      this.render()
    })
  }

  private commitCaption() {
    const pos = this.getPos()
    if (pos === undefined || !this.view.editable) return
    const value = this.caption.value
    if (value === this.node.attrs.caption) return
    this.view.dispatch(
      this.view.state.tr.setNodeAttribute(pos, "caption", value)
    )
  }

  private selectBlock() {
    const pos = this.getPos()
    if (pos === undefined) return
    this.view.dispatch(
      this.view.state.tr.setSelection(
        NodeSelection.create(this.view.state.doc, pos)
      )
    )
    this.view.focus()
  }

  // Removing goes through the document like Backspace, so the file drop plugin holds the
  // upload for the Undo grace and Undo brings the block back with its retry intact.
  protected removeBlock() {
    const pos = this.getPos()
    if (pos === undefined || !this.view.editable) return
    this.view.dispatch(
      this.view.state.tr.delete(pos, pos + this.node.nodeSize)
    )
  }

  protected renderCaption() {
    const caption = this.node.attrs.caption as string
    if (document.activeElement !== this.caption) this.caption.value = caption
    this.caption.classList.toggle("hidden", !this.view.editable && !caption)
  }

  protected abstract render(): void

  update(node: Node) {
    if (node.type !== this.node.type) return false
    const fileChanged = node.attrs.fileId !== this.node.attrs.fileId
    this.node = node
    if (fileChanged) {
      this.unsubscribe()
      this.unsubscribe = this.subscribe()
    }
    this.render()
    return true
  }

  stopEvent(event: Event) {
    const target = event.target
    if (!(target instanceof globalThis.Node)) return false
    const control =
      target instanceof Element ? target.closest("input, button, a") : null
    return control !== null && this.dom.contains(control)
  }

  ignoreMutation() {
    return true
  }

  destroy() {
    this.unsubscribe()
  }
}

class ImageBlockView extends FileBlockViewBase {
  dom: HTMLElement
  private frame: HTMLDivElement
  private image: HTMLImageElement
  private progress: HTMLDivElement
  private progressBar: HTMLDivElement
  private failure: HTMLDivElement
  private failureText: HTMLSpanElement
  private notice: HTMLDivElement
  private openLink: HTMLAnchorElement
  private downloadLink: HTMLAnchorElement
  private retryButton: HTMLButtonElement
  private loadedSrc: string | null = null
  // One reload per address after a fresh media session, so a dead file never loops.
  private reloadedSrc: string | null = null

  constructor(
    node: Node,
    view: EditorView,
    getPos: GetPos,
    bridge: FileBridge
  ) {
    super(node, view, getPos, bridge)
    this.dom = document.createElement("figure")
    this.dom.contentEditable = "false"
    this.dom.className = "group/image my-2 flex flex-col items-center"

    this.frame = document.createElement("div")
    this.frame.className =
      "relative w-full overflow-hidden rounded-md bg-muted bg-cover bg-center"

    this.image = document.createElement("img")
    this.image.alt = ""
    this.image.decoding = "async"
    this.image.draggable = false
    this.image.className =
      "absolute inset-0 size-full object-contain opacity-0 transition-opacity duration-300 data-loaded:opacity-100"
    this.image.addEventListener("load", () => {
      const src = this.image.getAttribute("src")
      this.loadedSrc = src
      this.image.toggleAttribute("data-loaded", true)
      const fileId = this.fileId
      if (src !== null && !src.startsWith("blob:") && fileId) {
        this.bridge.releaseUpload(fileId)
      }
    })
    this.image.addEventListener("error", () => void this.reloadAfterRefresh())

    this.progress = document.createElement("div")
    this.progress.className =
      "absolute inset-x-0 bottom-0 h-1 bg-background/60"
    this.progressBar = document.createElement("div")
    this.progressBar.className = "h-full bg-primary transition-[width]"
    this.progress.append(this.progressBar)

    this.notice = document.createElement("div")
    this.notice.className =
      "absolute inset-0 flex items-center justify-center p-4 text-center text-sm whitespace-pre-line text-muted-foreground"

    this.failureText = document.createElement("span")
    this.retryButton = actionButton(ICONS.retry, "Retry upload", () =>
      this.state?.retry?.()
    )
    this.failure = document.createElement("div")
    this.failure.className =
      "absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/80 p-4 text-center text-sm text-destructive"
    const failureActions = document.createElement("div")
    failureActions.className = "flex items-center gap-1"
    failureActions.append(
      this.retryButton,
      actionButton(ICONS.remove, "Remove image", () => this.removeBlock())
    )
    this.failure.append(this.failureText, failureActions)

    this.openLink = actionLink(ICONS.open, "Open in new tab")
    this.downloadLink = actionLink(ICONS.download, "Download")
    const actions = document.createElement("div")
    actions.className =
      "absolute top-2 right-2 flex items-center gap-0.5 rounded-md border border-border bg-background/90 p-0.5 opacity-0 shadow-sm transition-opacity group-hover/image:opacity-100 focus-within:opacity-100 max-md:opacity-100"
    actions.append(this.openLink, this.downloadLink)

    this.frame.append(
      this.image,
      this.notice,
      this.progress,
      this.failure,
      actions
    )
    this.dom.append(this.frame, this.caption)
    this.start()
  }

  // An expired or missing media cookie fails the image; a fresh session usually fixes it.
  private async reloadAfterRefresh() {
    const src = this.image.getAttribute("src")
    if (src === null || src.startsWith("blob:") || this.reloadedSrc === src) return
    this.reloadedSrc = src
    await this.bridge.refreshMedia().catch(() => undefined)
    if (this.image.getAttribute("src") !== src) return
    this.image.removeAttribute("src")
    this.image.src = src
  }

  protected render() {
    const state = this.state
    this.dom.dataset.blockId = (this.node.attrs.id as string | null) ?? ""
    const displayWidth = this.node.attrs.displayWidth as number | null
    const width = state?.width ?? null
    const height = state?.height ?? null
    const sized = width !== null && height !== null
    const previewSuppressed =
      state?.status === "ready" &&
      state.previewUrl === null &&
      !isPreviewableImageSize(width, height)
    // The box takes the picture's exact shape before a pixel arrives, never wider than it. A
    // picture that will never be drawn gets a plain frame, since a 60,000 × 50 shape is 1 px tall.
    const shaped = sized && !previewSuppressed
    this.frame.style.aspectRatio = shaped ? `${width} / ${height}` : ""
    this.frame.style.maxWidth = displayWidth
      ? `${displayWidth}px`
      : shaped
        ? `${width}px`
        : ""
    this.frame.classList.toggle("min-h-40", !shaped)

    const placeholder = thumbhashToDataUrl(state?.thumbhash)
    this.frame.style.backgroundImage =
      placeholder && this.loadedSrc === null ? `url("${placeholder}")` : ""

    const src = state?.previewUrl ?? null
    if (src === null) {
      this.image.removeAttribute("src")
      this.image.removeAttribute("data-loaded")
      this.loadedSrc = null
    } else if (this.image.getAttribute("src") !== src) {
      // Swapping a loaded local copy for the server's keeps the picture on screen.
      if (this.loadedSrc === null) this.image.removeAttribute("data-loaded")
      this.image.src = src
    }
    this.image.alt = (this.node.attrs.caption as string) || state?.filename || ""

    const uploading = state?.status === "uploading"
    this.progress.classList.toggle("hidden", !uploading)
    this.progressBar.style.width = `${state?.progress ?? 0}%`

    const failed = state?.status === "error"
    this.failure.classList.toggle("hidden", !failed)
    this.failureText.textContent = state && failed ? errorText(state) : ""
    this.retryButton.classList.toggle("hidden", !state?.retry)

    const notice =
      state === null
        ? "No image"
        : state.status === "missing" || state.status === "pending"
          ? statusLabel(state)
          : previewSuppressed
            ? oversizedLabel(state)
            : null
    this.notice.classList.toggle("hidden", notice === null)
    this.notice.textContent = notice ?? ""

    setLink(this.openLink, state?.openUrl ?? null)
    setLink(this.downloadLink, state?.downloadUrl ?? null)
    this.renderCaption()
  }
}

class FileBlockView extends FileBlockViewBase {
  dom: HTMLDivElement
  private name: HTMLSpanElement
  private details: HTMLSpanElement
  private progress: HTMLDivElement
  private progressBar: HTMLDivElement
  private openLink: HTMLAnchorElement
  private downloadLink: HTMLAnchorElement
  private retryButton: HTMLButtonElement
  private removeButton: HTMLButtonElement

  constructor(
    node: Node,
    view: EditorView,
    getPos: GetPos,
    bridge: FileBridge
  ) {
    super(node, view, getPos, bridge)
    this.dom = document.createElement("div")
    this.dom.contentEditable = "false"
    this.dom.className = "my-2 flex flex-col"

    const card = document.createElement("div")
    card.className =
      "flex items-center gap-3 rounded-md border border-border bg-background px-3 py-2"

    const glyph = document.createElement("span")
    glyph.className =
      "flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
    glyph.append(iconElement(ICONS.paperclip, "size-4"))

    const body = document.createElement("div")
    body.className = "flex min-w-0 flex-1 flex-col gap-0.5"
    this.name = document.createElement("span")
    this.name.className = "truncate text-sm font-medium"
    this.details = document.createElement("span")
    this.details.className =
      "truncate text-xs text-muted-foreground tabular-nums data-error:text-destructive"
    this.progress = document.createElement("div")
    this.progress.className = "h-1 overflow-hidden rounded-full bg-muted"
    this.progressBar = document.createElement("div")
    this.progressBar.className = "h-full bg-primary transition-[width]"
    this.progress.append(this.progressBar)
    body.append(this.name, this.details, this.progress)

    this.openLink = actionLink(ICONS.open, "Open in new tab")
    this.downloadLink = actionLink(ICONS.download, "Download")
    this.retryButton = actionButton(ICONS.retry, "Retry upload", () =>
      this.state?.retry?.()
    )
    this.removeButton = actionButton(ICONS.remove, "Remove file", () =>
      this.removeBlock()
    )
    const actions = document.createElement("div")
    actions.className = "flex shrink-0 items-center gap-0.5"
    actions.append(
      this.openLink,
      this.downloadLink,
      this.retryButton,
      this.removeButton
    )

    card.append(glyph, body, actions)
    this.dom.append(card, this.caption)
    this.start()
  }

  protected render() {
    const state = this.state
    this.dom.dataset.blockId = (this.node.attrs.id as string | null) ?? ""
    this.name.textContent = state?.filename || "File"
    this.details.textContent = state ? statusLabel(state) : "No file"
    this.details.toggleAttribute("data-error", state?.status === "error")

    const uploading = state?.status === "uploading"
    this.progress.classList.toggle("hidden", !uploading)
    this.progressBar.style.width = `${state?.progress ?? 0}%`

    const failed = state?.status === "error"
    this.retryButton.classList.toggle("hidden", !failed || !state?.retry)
    this.removeButton.classList.toggle("hidden", !failed)
    setLink(this.openLink, state?.openUrl ?? null)
    setLink(this.downloadLink, state?.downloadUrl ?? null)
    this.renderCaption()
  }
}

export { FileBlockView, ImageBlockView }

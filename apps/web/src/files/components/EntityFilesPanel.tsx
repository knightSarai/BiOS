import { useId, useMemo, useRef } from "react"
import {
  fileOwnerKeyOf,
  type FileOwner,
  type FileOwnerKey,
} from "@knight-os/data/domain"
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import { atom, useAtom, useAtomValue, useStore } from "jotai"
import {
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  File,
  FileText,
  Film,
  Music,
  Paperclip,
  RotateCcw,
  Trash2,
  Unlink,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { OFFLINE_ACTION_MESSAGE, useIsOffline } from "@/data/connection"
import {
  useAttachFile,
  useDeleteFile,
  useDetachFile,
  useReorderOwnerFiles,
  useRestoreFile,
} from "@/data/file-mutations"
import { ownerFilesQuery } from "@/data/file-queries"
import type { OwnerFiles } from "@/data/types"
import { cn } from "@/lib/utils"
import { buildFileUrl } from "../file-url"
import {
  formatFileSize,
  isInlineImageMime,
  isPreviewableImageSize,
  thumbhashToDataUrl,
} from "../image-meta"
import { refreshMediaSession, useFilesBaseUrl } from "../media-session"
import {
  clearUploadEntry,
  fileUploadsAtom,
  uploadFile,
  type FileUploadEntry,
} from "../upload-store"

type EntityFilesWorkspace = { id: string; slug: string }

type EntityFilesPanelProps = {
  owner: FileOwner
  workspace: EntityFilesWorkspace
  variant?: "panel" | "full"
  className?: string
}

type AttachedRow = OwnerFiles[number]
type AttachedFile = AttachedRow["file"]

const iconButtonClassName = "text-muted-foreground max-md:size-11"

const FileKindIcon = ({
  mimeType,
  className,
}: {
  mimeType: string
  className?: string
}) => {
  const type = mimeType.toLowerCase()
  const Icon =
    type === "application/pdf"
      ? FileText
      : type.startsWith("video/")
        ? Film
        : type.startsWith("audio/")
          ? Music
          : File
  return <Icon aria-hidden className={className} />
}

// An expired or missing media cookie fails the thumbnail; one reload per address after a fresh
// session, marked on the element itself, so a dead file never loops.
const reloadAfterRefresh = async (
  image: HTMLImageElement,
  queryClient: QueryClient
) => {
  const src = image.getAttribute("src")
  if (src === null || image.dataset.reloadedSrc === src) return
  image.dataset.reloadedSrc = src
  await refreshMediaSession(queryClient).catch(() => undefined)
  if (image.getAttribute("src") !== src) return
  image.removeAttribute("src")
  image.src = src
}

const useOwnerUploads = (ownerKey: FileOwnerKey, attached: OwnerFiles) => {
  const entries = useAtomValue(fileUploadsAtom)
  const attachedIds = new Set(attached.map((row) => row.file.id))
  return Object.values(entries).filter(
    (entry) => entry.ownerKey === ownerKey && !attachedIds.has(entry.fileId)
  )
}

const useEntityFiles = (owner: FileOwner, workspace: EntityFilesWorkspace) => {
  const ownerKey = fileOwnerKeyOf(owner)
  const store = useStore()
  const queryClient = useQueryClient()
  const { data } = useQuery(ownerFilesQuery(workspace.slug, ownerKey))
  const attach = useAttachFile(workspace.slug)
  const detach = useDetachFile(workspace.slug)
  const reorder = useReorderOwnerFiles(workspace.slug)
  const remove = useDeleteFile(workspace.slug)
  const restore = useRestoreFile(workspace.slug)
  const rows = data ?? []
  const order = rows.map((row) => row.file.id)

  const upload = (files: readonly globalThis.File[]) => {
    // Bytes upload in parallel; finalizing in selection order keeps the tray matching what was picked.
    let previous: Promise<unknown> | undefined
    for (const file of files) {
      const { done } = uploadFile({
        store,
        queryClient,
        workspaceSlug: workspace.slug,
        file,
        attachToOwner: owner,
        beforeFinalize: previous,
      })
      previous = done.catch(() => undefined)
    }
  }

  const move = (fileId: string, offset: -1 | 1) => {
    const from = order.indexOf(fileId)
    const to = from + offset
    if (from < 0 || to < 0 || to >= order.length) return
    const next = [...order]
    next.splice(from, 1)
    next.splice(to, 0, fileId)
    reorder.mutate({ ownerKey, fileIds: next })
  }

  const detachWithUndo = (file: AttachedFile) => {
    const before = order
    detach.mutate(
      { fileId: file.id, ownerKey },
      {
        onSuccess: () =>
          toast.success(`Detached ${file.filename}`, {
            action: {
              label: "Undo",
              onClick: () =>
                void attach
                  .mutateAsync({ fileId: file.id, ownerKey })
                  .then(() => reorder.mutate({ ownerKey, fileIds: before })),
            },
          }),
      }
    )
  }

  const deleteWithUndo = (file: AttachedFile) => {
    remove.mutate(
      { id: file.id, onlyOwnerKey: ownerKey },
      {
        onSuccess: () =>
          toast.success(`Deleted ${file.filename}`, {
            action: {
              label: "Undo",
              onClick: () => restore.mutate({ id: file.id }),
            },
          }),
      }
    )
  }

  return {
    ownerKey,
    rows,
    loaded: data !== undefined,
    upload,
    move,
    detach: detachWithUndo,
    remove: deleteWithUndo,
  }
}

function EntityFilesPanel({
  owner,
  workspace,
  variant = "panel",
  className,
}: EntityFilesPanelProps) {
  const { ownerKey, rows, loaded, upload, move, detach, remove } =
    useEntityFiles(owner, workspace)
  const uploads = useOwnerUploads(ownerKey, rows)
  const baseUrl = useFilesBaseUrl()
  const offline = useIsOffline()
  const store = useStore()
  const queryClient = useQueryClient()
  // The panel can be on the page twice (side column and narrow layout), so the id can't come from the owner.
  const headingId = useId()
  // One drag highlight per panel instance; a shared atom would light up both copies.
  const dragOverAtom = useMemo(() => atom(false), [])
  const [dragOver, setDragOver] = useAtom(dragOverAtom)
  const inputRef = useRef<HTMLInputElement>(null)
  const full = variant === "full"

  const urlOf = (file: AttachedFile, download?: boolean) =>
    baseUrl === undefined
      ? undefined
      : buildFileUrl({
          baseUrl,
          workspaceId: workspace.id,
          fileId: file.id,
          filename: file.filename,
          download,
        })

  const dropFiles = (event: React.DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return
    event.preventDefault()
    setDragOver(false)
    if (offline) return
    upload([...event.dataTransfer.files])
  }

  const preview = (file: AttachedFile) => {
    const box = full ? "size-12" : "size-8"
    if (
      isInlineImageMime(file.mimeType) &&
      isPreviewableImageSize(file.width, file.height)
    ) {
      const src = urlOf(file)
      const placeholder = thumbhashToDataUrl(file.thumbhash)
      return (
        <span
          className={cn(
            "relative shrink-0 overflow-hidden rounded-sm bg-muted",
            box
          )}
        >
          {placeholder ? (
            <img
              src={placeholder}
              alt=""
              aria-hidden
              className="absolute inset-0 size-full object-cover"
            />
          ) : null}
          {src ? (
            <img
              src={src}
              alt={file.filename}
              loading="lazy"
              decoding="async"
              onError={(event) =>
                void reloadAfterRefresh(event.currentTarget, queryClient)
              }
              className="absolute inset-0 size-full object-cover"
            />
          ) : null}
        </span>
      )
    }
    return (
      <span
        className={cn(
          "flex shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground",
          box
        )}
      >
        <FileKindIcon
          mimeType={file.mimeType}
          className={full ? "size-5" : "size-4"}
        />
      </span>
    )
  }

  const actionClassName =
    "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50 max-md:size-11"
  const actionButtonClassName = "text-muted-foreground max-md:size-11"

  // A file another item or a body still shows only detaches here, so a tray never breaks it.
  const fileRow = ({ file, usedElsewhere }: AttachedRow, index: number) => {
    const openUrl = urlOf(file)
    const downloadUrl = urlOf(file, true)
    return (
      <li
        key={file.id}
        aria-label={file.filename}
        className={cn(
          "group/file flex items-center gap-2 rounded-md px-2 hover:bg-accent/60",
          full ? "min-h-14 py-1" : "min-h-10 py-1 max-md:min-h-11"
        )}
      >
        {preview(file)}
        <span className="flex min-w-0 flex-1 flex-col">
          <span dir="auto" title={file.filename} className="truncate">
            {file.filename}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {formatFileSize(file.sizeBytes)} · {file.mimeType}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5 opacity-100 md:opacity-0 md:group-focus-within/file:opacity-100 md:group-hover/file:opacity-100">
          <a
            href={openUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${file.filename}`}
            title="Open"
            className={actionClassName}
          >
            <ExternalLink className="size-3.5" />
          </a>
          <a
            href={downloadUrl}
            aria-label={`Download ${file.filename}`}
            title="Download"
            className={actionClassName}
          >
            <Download className="size-3.5" />
          </a>
          {rows.length > 1 ? (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${file.filename} up`}
                title={offline ? OFFLINE_ACTION_MESSAGE : "Move up"}
                disabled={offline || index === 0}
                onClick={() => move(file.id, -1)}
                className={actionButtonClassName}
              >
                <ChevronUp className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${file.filename} down`}
                title={offline ? OFFLINE_ACTION_MESSAGE : "Move down"}
                disabled={offline || index === rows.length - 1}
                onClick={() => move(file.id, 1)}
                className={actionButtonClassName}
              >
                <ChevronDown className="size-3.5" />
              </Button>
            </>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Detach ${file.filename}`}
            title={offline ? OFFLINE_ACTION_MESSAGE : "Detach"}
            disabled={offline}
            onClick={() => detach(file)}
            className={actionButtonClassName}
          >
            <Unlink className="size-3.5" />
          </Button>
          {usedElsewhere ? null : (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete ${file.filename}`}
              title={offline ? OFFLINE_ACTION_MESSAGE : "Delete"}
              disabled={offline}
              onClick={() => remove(file)}
              className={cn(actionButtonClassName, "hover:text-destructive")}
            >
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </span>
      </li>
    )
  }

  const uploadRow = (entry: FileUploadEntry) => (
    <li
      key={entry.fileId}
      aria-label={`Uploading ${entry.filename}`}
      className={cn(
        "flex items-center gap-2 rounded-md px-2",
        full ? "min-h-14 py-1" : "min-h-10 py-1 max-md:min-h-11"
      )}
    >
      <span
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-sm bg-muted text-muted-foreground",
          full ? "size-12" : "size-8"
        )}
      >
        {entry.objectUrl ? (
          <img
            src={entry.objectUrl}
            alt=""
            aria-hidden
            className="size-full object-cover"
          />
        ) : (
          <FileKindIcon mimeType={entry.mimeType} className="size-4" />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span dir="auto" title={entry.filename} className="truncate">
          {entry.filename}
        </span>
        {entry.status === "error" ? (
          <span role="alert" className="truncate text-xs text-destructive">
            {entry.error ?? "The upload failed."}
          </span>
        ) : (
          <progress
            aria-label={`Upload progress for ${entry.filename}`}
            max={100}
            value={entry.progress}
            className="h-1 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
          />
        )}
      </span>
      {entry.status === "error" ? (
        <span className="flex shrink-0 items-center gap-0.5">
          {entry.retry ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Retry ${entry.filename}`}
              title={offline ? OFFLINE_ACTION_MESSAGE : "Retry"}
              disabled={offline}
              onClick={entry.retry}
              className={actionButtonClassName}
            >
              <RotateCcw className="size-3.5" />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Dismiss ${entry.filename}`}
            title="Dismiss"
            onClick={() => clearUploadEntry(store, entry.fileId)}
            className={actionButtonClassName}
          >
            <X className="size-3.5" />
          </Button>
        </span>
      ) : null}
    </li>
  )

  return (
    <section
      aria-labelledby={headingId}
      onDragOver={(event) => {
        if (offline || !event.dataTransfer.types.includes("Files")) return
        event.preventDefault()
        event.dataTransfer.dropEffect = "copy"
        if (!dragOver) setDragOver(true)
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        setDragOver(false)
      }}
      onDrop={dropFiles}
      className={cn(
        "flex flex-col gap-1 rounded-md text-sm outline-2 -outline-offset-2 outline-transparent transition-colors",
        dragOver && "bg-accent/40 outline-ring/60 outline-dashed",
        className
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h2
          id={headingId}
          className={cn(
            "px-2 text-muted-foreground",
            full ? "text-sm" : "text-xs"
          )}
        >
          Files
        </h2>
        <Button
          variant="ghost"
          size={full ? "sm" : "icon-sm"}
          aria-label="Attach file"
          title={offline ? OFFLINE_ACTION_MESSAGE : "Attach file"}
          disabled={offline}
          onClick={() => inputRef.current?.click()}
          className={full ? "text-muted-foreground" : iconButtonClassName}
        >
          <Paperclip data-icon={full ? "inline-start" : undefined} />
          {full ? "Attach file" : null}
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-label="Choose files to attach"
          disabled={offline}
          onChange={(event) => {
            const input = event.currentTarget
            upload([...(input.files ?? [])])
            input.value = ""
          }}
        />
      </div>

      {loaded && rows.length === 0 && uploads.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">No files yet.</p>
      ) : null}
      {rows.length > 0 || uploads.length > 0 ? (
        <ul aria-label="Attached files" className="flex flex-col">
          {rows.map((row, index) => fileRow(row, index))}
          {uploads.map(uploadRow)}
        </ul>
      ) : null}
    </section>
  )
}

export { EntityFilesPanel }

import { now, parseUtc, secondsBetween } from "@knight-os/core/datetime"
import {
  fileOwnerKeyOf,
  uuidV7,
  type FileOwner,
  type FileOwnerKey,
} from "@knight-os/data/domain"
import type { QueryClient } from "@tanstack/react-query"
import { atom, type createStore } from "jotai"
import { dataKeys } from "@/data/keys"
import { getUserFacingErrorMessage } from "@/lib/errors"
import { trpcClient } from "@/trpc/client"
import {
  extractImageMeta,
  isInlineImageMime,
  type ImageMeta,
} from "./image-meta"

type Store = ReturnType<typeof createStore>

type FileUploadStatus = "uploading" | "ready" | "error"

type FileUploadEntry = {
  fileId: string
  filename: string
  mimeType: string
  sizeBytes: number
  status: FileUploadStatus
  progress: number
  objectUrl: string | null
  ownerKey?: FileOwnerKey
  width?: number
  height?: number
  thumbhash?: string
  error?: string
  retry?: () => void
}

type PreparedUpload = Awaited<
  ReturnType<typeof trpcClient.files.prepareUpload.mutate>
>
type FinalizedUpload = Awaited<
  ReturnType<typeof trpcClient.files.finalizeUpload.mutate>
>

type UploadFileOptions = {
  store: Store
  queryClient: QueryClient
  workspaceSlug: string
  file: File
  fileId?: string
  attachToOwner?: FileOwner
  // Waits for an earlier file in the same batch before finalizing so tray order matches selection order.
  beforeFinalize?: Promise<unknown>
  // An expired upload URL can't be minted again for the same id, so retry moves to a new one.
  onFileIdChange?: (from: string, to: string) => void
}

const OCTET_STREAM = "application/octet-stream"
// A PUT that starts this close to expiry may be cut off before the bytes land.
const UPLOAD_URL_MARGIN_SECONDS = 30
// Storage refuses to overwrite a key (S3 412, local 409): an earlier PUT whose answer was lost may have landed, so finalize decides.
const ALREADY_STORED_STATUSES: ReadonlySet<number> = new Set([409, 412])

const fileUploadsAtom = atom<Record<string, FileUploadEntry>>({})

const updateEntry = (
  store: Store,
  fileId: string,
  change: (entry: FileUploadEntry) => FileUploadEntry
) => {
  const entries = store.get(fileUploadsAtom)
  const entry = entries[fileId]
  if (!entry) return
  store.set(fileUploadsAtom, { ...entries, [fileId]: change(entry) })
}

const clearUploadEntry = (store: Store, fileId: string) => {
  const entries = store.get(fileUploadsAtom)
  const entry = entries[fileId]
  if (!entry) return
  if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl)
  store.set(
    fileUploadsAtom,
    Object.fromEntries(Object.entries(entries).filter(([id]) => id !== fileId))
  )
}

const isUnexpired = (prepared: PreparedUpload) =>
  secondsBetween(parseUtc(now()), prepared.expiresAt) >
  UPLOAD_URL_MARGIN_SECONDS

class UploadRequestError extends Error {
  constructor(status: number) {
    super(
      status === 0
        ? "The upload couldn't reach the server."
        : `The upload was refused (${status}).`
    )
    this.name = "UploadRequestError"
  }
}

// fetch can't report upload progress, so the bytes go through XMLHttpRequest.
const putBytes = (
  prepared: PreparedUpload,
  file: File,
  onProgress: (progress: number) => void
) =>
  new Promise<"stored" | "already-stored">((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open(prepared.method, prepared.uploadUrl)
    for (const [name, value] of Object.entries(prepared.headers)) {
      // The browser sets Content-Length itself and refuses a script that tries to.
      if (name.toLowerCase() === "content-length") continue
      request.setRequestHeader(name, value)
    }
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(
          Math.min(100, Math.round((event.loaded / event.total) * 100))
        )
      }
    })
    request.addEventListener("load", () => {
      if (request.status >= 200 && request.status < 300) resolve("stored")
      else if (ALREADY_STORED_STATUSES.has(request.status))
        resolve("already-stored")
      else reject(new UploadRequestError(request.status))
    })
    request.addEventListener("error", () => reject(new UploadRequestError(0)))
    request.addEventListener("abort", () => reject(new UploadRequestError(0)))
    request.send(file)
  })

const errorMessageOf = (error: unknown) =>
  error instanceof UploadRequestError
    ? error.message
    : getUserFacingErrorMessage(error)

const uploadFile = ({
  store,
  queryClient,
  workspaceSlug,
  file,
  fileId: requestedId,
  attachToOwner,
  beforeFinalize,
  onFileIdChange,
}: UploadFileOptions) => {
  const filename = file.name || "file"
  const mimeType = file.type || OCTET_STREAM
  const objectUrl = isInlineImageMime(mimeType)
    ? URL.createObjectURL(file)
    : null
  const metaPromise = extractImageMeta(file)

  let fileId = requestedId ?? uuidV7()
  let prepared: PreparedUpload | null = null
  let uploaded = false

  const showMeta = (meta: ImageMeta | null) => {
    if (!meta) return
    updateEntry(store, fileId, (entry) => ({
      ...entry,
      width: meta.width,
      height: meta.height,
      ...(meta.thumbhash !== undefined && { thumbhash: meta.thumbhash }),
    }))
  }

  const moveToFreshId = () => {
    const from = fileId
    const to = uuidV7()
    const entries = store.get(fileUploadsAtom)
    const { [from]: entry, ...rest } = entries
    if (entry)
      store.set(fileUploadsAtom, { ...rest, [to]: { ...entry, fileId: to } })
    fileId = to
    prepared = null
    uploaded = false
    onFileIdChange?.(from, to)
  }

  const run = async (): Promise<FinalizedUpload> => {
    updateEntry(store, fileId, (entry) => ({
      ...entry,
      status: "uploading",
      progress: uploaded ? 100 : 0,
      error: undefined,
      retry: undefined,
    }))
    try {
      if (prepared && !uploaded && !isUnexpired(prepared)) moveToFreshId()
      if (!prepared) {
        prepared = await trpcClient.files.prepareUpload.mutate({
          workspace: workspaceSlug,
          id: fileId,
          filename,
          mimeType,
          sizeBytes: file.size,
        })
      }
      const target = prepared
      if (!uploaded) {
        const outcome = await putBytes(target, file, (progress) =>
          updateEntry(store, fileId, (entry) => ({ ...entry, progress }))
        )
        // A refused overwrite stays retryable: if finalize then finds no bytes, retry PUTs again.
        uploaded = outcome === "stored"
      }
      const meta = await metaPromise
      if (beforeFinalize) await beforeFinalize.catch(() => undefined)
      const finalized = await trpcClient.files.finalizeUpload.mutate({
        workspace: workspaceSlug,
        fileId,
        ...(meta && { width: meta.width, height: meta.height }),
        ...(meta?.thumbhash !== undefined && { thumbhash: meta.thumbhash }),
        ...(attachToOwner && { attachToOwner }),
      })
      const detailKey = dataKeys.fileDetail(workspaceSlug, finalized.file.id)
      // A lookup sent while the row was still pending would answer null over the ready row.
      await queryClient.cancelQueries({ queryKey: detailKey })
      queryClient.setQueryData(detailKey, finalized.file)
      if (attachToOwner) {
        // The tray shows the upload row until its list holds the file, then drops the row.
        await queryClient.invalidateQueries({
          queryKey: dataKeys.fileOwnerLists(workspaceSlug),
        })
        clearUploadEntry(store, fileId)
        return finalized
      }
      updateEntry(store, fileId, (entry) => ({
        ...entry,
        status: "ready",
        progress: 100,
      }))
      return finalized
    } catch (error) {
      updateEntry(store, fileId, (entry) => ({
        ...entry,
        status: "error",
        error: errorMessageOf(error),
        retry: () => void run().catch(() => undefined),
      }))
      throw error
    }
  }

  store.set(fileUploadsAtom, {
    ...store.get(fileUploadsAtom),
    [fileId]: {
      fileId,
      filename,
      mimeType,
      sizeBytes: file.size,
      status: "uploading",
      progress: 0,
      objectUrl,
      ...(attachToOwner && { ownerKey: fileOwnerKeyOf(attachToOwner) }),
    },
  })
  void metaPromise.then(showMeta)

  return { fileId, done: run() }
}

export { clearUploadEntry, fileUploadsAtom, uploadFile }
export type { FileUploadEntry, FileUploadStatus, UploadFileOptions }

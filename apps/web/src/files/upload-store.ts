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
import { getUserFacingErrorMessage, isTRPCClientError } from "@/lib/errors"
import { trpcClient } from "@/trpc/client"
import {
  extractImageMeta,
  inspectImage,
  type ImageInspection,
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
  // Stops the request in flight; the entry's File and retry go with the entry when it's cleared.
  cancel: () => void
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
  // A conflict on the id (another device took it) moves the upload to a new one.
  onFileIdChange?: (from: string, to: string) => void
}

const OCTET_STREAM = "application/octet-stream"
// A PUT that starts this close to expiry may be cut off before the bytes land.
const UPLOAD_URL_MARGIN_SECONDS = 30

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
  entry.cancel()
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
  constructor(readonly status: number) {
    super(
      status === 0
        ? "The upload couldn't reach the server."
        : `The upload was refused (${status}).`
    )
    this.name = "UploadRequestError"
  }
}

class UploadCanceledError extends Error {
  constructor() {
    super("The upload was canceled.")
    this.name = "UploadCanceledError"
  }
}

// Local storage and S3's If-None-Match both answer 412 when bytes already sit at the key; a 409
// is a passing conflict and gets retried like any other failure.
const ALREADY_STORED = 412

type PutOutcome = "stored" | "already-stored"

// fetch can't report upload progress, so the bytes go through XMLHttpRequest.
const putBytes = (
  prepared: PreparedUpload,
  file: File,
  onProgress: (progress: number) => void,
  signal: AbortSignal
) =>
  new Promise<PutOutcome>((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadCanceledError())
      return
    }
    const request = new XMLHttpRequest()
    signal.addEventListener("abort", () => request.abort(), { once: true })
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
      else if (request.status === ALREADY_STORED) resolve("already-stored")
      else reject(new UploadRequestError(request.status))
    })
    request.addEventListener("error", () => reject(new UploadRequestError(0)))
    request.addEventListener("abort", () =>
      reject(signal.aborted ? new UploadCanceledError() : new UploadRequestError(0))
    )
    request.send(file)
  })

const errorMessageOf = (error: unknown) =>
  error instanceof UploadRequestError
    ? error.message
    : getUserFacingErrorMessage(error)

const isIdConflict = (error: unknown) =>
  isTRPCClientError(error) && error.data?.code === "CONFLICT"

const isBadRequest = (error: unknown) =>
  isTRPCClientError(error) && error.data?.code === "BAD_REQUEST"

// A file the server refuses by size or type is refused again on retry, so no Retry is offered.
const isRetryable = (error: unknown, stage: "prepare" | "upload" | "finalize") =>
  !(stage === "prepare" && isBadRequest(error))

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
  const inspection = inspectImage(file)
  const metaPromise = inspection.then((inspected) => extractImageMeta(file, inspected))
  const controller = new AbortController()
  const { signal } = controller

  let fileId = requestedId ?? uuidV7()
  let prepared: PreparedUpload | null = null
  let uploaded = false
  // Bytes found already stored at the key were not checked by this client; if finalize then
  // refuses them, the retry starts over on a fresh id instead of finalizing them again.
  let storedByEarlierAttempt = false
  let needsFreshId = false

  // The preview is drawn by the browser, so it only exists for an image safe to decode.
  const showPreview = (inspected: ImageInspection | null) => {
    if (inspected?.plan !== "decode" || !store.get(fileUploadsAtom)[fileId]) return
    const objectUrl = URL.createObjectURL(file)
    updateEntry(store, fileId, (entry) => ({ ...entry, objectUrl }))
  }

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
    storedByEarlierAttempt = false
    needsFreshId = false
    onFileIdChange?.(from, to)
  }

  // The same id is asked for again on retry: the server hands back a fresh URL for the row
  // it already holds, so a lost response never strands the block on a dead id.
  const prepare = async () => {
    const input = {
      workspace: workspaceSlug,
      filename,
      mimeType,
      sizeBytes: file.size,
    }
    try {
      return await trpcClient.files.prepareUpload.mutate(
        { ...input, id: fileId },
        { signal }
      )
    } catch (error) {
      if (!isIdConflict(error)) throw error
      moveToFreshId()
      return trpcClient.files.prepareUpload.mutate(
        { ...input, id: fileId },
        { signal }
      )
    }
  }

  const run = async (): Promise<FinalizedUpload> => {
    let stage: "prepare" | "upload" | "finalize" = "prepare"
    updateEntry(store, fileId, (entry) => ({
      ...entry,
      status: "uploading",
      progress: uploaded ? 100 : 0,
      error: undefined,
      retry: undefined,
    }))
    try {
      if (needsFreshId) moveToFreshId()
      if (prepared && !uploaded && !isUnexpired(prepared)) prepared = null
      if (!prepared) prepared = await prepare()
      const target = prepared
      stage = "upload"
      if (!uploaded) {
        const outcome = await putBytes(
          target,
          file,
          (progress) =>
            updateEntry(store, fileId, (entry) => ({ ...entry, progress })),
          signal
        )
        uploaded = true
        storedByEarlierAttempt = outcome === "already-stored"
      }
      stage = "finalize"
      const meta = await metaPromise
      if (beforeFinalize) await beforeFinalize.catch(() => undefined)
      const finalized = await trpcClient.files.finalizeUpload.mutate(
        {
          workspace: workspaceSlug,
          fileId,
          ...(meta && { width: meta.width, height: meta.height }),
          ...(meta?.thumbhash !== undefined && { thumbhash: meta.thumbhash }),
          ...(attachToOwner && { attachToOwner }),
        },
        { signal }
      )
      const detailKey = dataKeys.fileDetail(workspaceSlug, finalized.file.id)
      // A lookup sent while the row was still pending would answer with the pending row.
      await queryClient.cancelQueries({ queryKey: detailKey })
      queryClient.setQueryData(detailKey, finalized.file)
      if (attachToOwner) {
        // The tray shows the upload row until its list holds the file, then drops the row.
        await queryClient.invalidateQueries({
          queryKey: dataKeys.fileOwnerLists(workspaceSlug),
        })
        if (!finalized.attached) {
          updateEntry(store, fileId, (entry) => ({
            ...entry,
            status: "error",
            error: "The file uploaded, but this item no longer exists to attach it to.",
            retry: undefined,
          }))
          return finalized
        }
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
      if (stage === "finalize" && storedByEarlierAttempt && isBadRequest(error)) {
        needsFreshId = true
      }
      // A canceled upload's entry is already gone; nothing is left to show the error on.
      if (!signal.aborted) {
        const retryable = isRetryable(error, stage)
        updateEntry(store, fileId, (entry) => ({
          ...entry,
          status: "error",
          error: errorMessageOf(error),
          retry: retryable ? () => void run().catch(() => undefined) : undefined,
        }))
      }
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
      objectUrl: null,
      cancel: () => controller.abort(),
      ...(attachToOwner && { ownerKey: fileOwnerKeyOf(attachToOwner) }),
    },
  })
  void inspection.then(showPreview)
  void metaPromise.then(showMeta)

  return { fileId, done: run() }
}

export { clearUploadEntry, fileUploadsAtom, UploadCanceledError, uploadFile }
export type { FileUploadEntry, FileUploadStatus, UploadFileOptions }

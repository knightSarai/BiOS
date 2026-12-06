import { now, parseUtc } from "@knight-os/core/datetime"
import type { AppRouter } from "@knight-os/server/trpc"
import { QueryObserver, type QueryClient } from "@tanstack/react-query"
import type { TRPCClient } from "@trpc/client"
import type { createStore } from "jotai"
import { fileQuery } from "@/data/file-queries"
import type { FileDetail } from "@/data/types"
import type { FileBlockKind, FileBridge } from "@/editor/file-bridge"
import { fileBlockState, NO_URLS, type FileUrls } from "./file-block-state"
import { buildFileUrl } from "./file-url"
import { isInlineImageMime } from "./image-meta"
import { mediaSessionQueryOptions, refreshMediaSession } from "./media-session"
import {
  clearUploadEntry,
  fileUploadsAtom,
  uploadFile,
} from "./upload-store"

type Store = ReturnType<typeof createStore>

type FileBridgeOptions = {
  store: Store
  queryClient: QueryClient
  client: TRPCClient<AppRouter>
  workspaceSlug: string
  workspaceId: string
}

const pickerAccept: Record<FileBlockKind, string> = {
  image: "image/*",
  file: "",
}

const createFileBridge = ({
  store,
  queryClient,
  client,
  workspaceSlug,
  workspaceId,
}: FileBridgeOptions): FileBridge => {
  const idListeners = new Set<(from: string, to: string) => void>()
  const watchers = new Map<string, number>()

  const releaseIfReady = (fileId: string) => {
    if (store.get(fileUploadsAtom)[fileId]?.status === "ready") {
      clearUploadEntry(store, fileId)
    }
  }

  // A finished upload's local copy is dropped once no block shows it; the server copy takes over.
  const releaseIfUnwatched = (fileId: string) => {
    if (!watchers.get(fileId)) releaseIfReady(fileId)
  }

  // Only an image keeps a local preview worth holding until the server copy has loaded.
  const releaseAfterFinalize = (fileId: string) => {
    const entry = store.get(fileUploadsAtom)[fileId]
    if (entry && entry.objectUrl === null) releaseIfReady(fileId)
    else releaseIfUnwatched(fileId)
  }

  const urlsOf = (
    fileId: string,
    file: FileDetail | null | undefined,
    baseUrl: string | undefined
  ): FileUrls => {
    // Until the media session lands, the files host has no cookie and would refuse the image.
    if (baseUrl === undefined || !file) return NO_URLS
    const base = { baseUrl, workspaceId, fileId, filename: file.filename }
    const url = buildFileUrl(base)
    return {
      remoteUrl: url,
      openUrl: url,
      downloadUrl: buildFileUrl({ ...base, download: true }),
    }
  }

  return {
    observe: (fileId, onChange) => {
      const fileObserver = new QueryObserver(
        queryClient,
        fileQuery(workspaceSlug, fileId)
      )
      const sessionObserver = new QueryObserver(
        queryClient,
        mediaSessionQueryOptions(client)
      )
      let lastUpload = store.get(fileUploadsAtom)[fileId]
      const emit = () => {
        const upload = store.get(fileUploadsAtom)[fileId]
        lastUpload = upload
        const file = fileObserver.getCurrentResult().data
        const baseUrl = sessionObserver.getCurrentResult().data?.filesBaseUrl
        onChange(
          fileBlockState(upload, file, urlsOf(fileId, file, baseUrl), parseUtc(now()))
        )
      }
      const emitIfUploadChanged = () => {
        if (store.get(fileUploadsAtom)[fileId] !== lastUpload) emit()
      }
      watchers.set(fileId, (watchers.get(fileId) ?? 0) + 1)
      const stops = [
        fileObserver.subscribe(emit),
        sessionObserver.subscribe(emit),
        store.sub(fileUploadsAtom, emitIfUploadChanged),
      ]
      emit()
      return () => {
        stops.forEach((stop) => stop())
        const remaining = (watchers.get(fileId) ?? 1) - 1
        if (remaining > 0) watchers.set(fileId, remaining)
        else watchers.delete(fileId)
        releaseIfUnwatched(fileId)
      }
    },
    startUploads: (files, preferred) =>
      files.map((file) => {
        const kind: FileBlockKind =
          preferred !== "file" && isInlineImageMime(file.type)
            ? "image"
            : "file"
        const { fileId, done } = uploadFile({
          store,
          queryClient,
          workspaceSlug,
          file,
          onFileIdChange: (from, to) =>
            idListeners.forEach((listener) => listener(from, to)),
        })
        // A failed upload shows on its block, with retry.
        done.then(
          (finalized) => releaseAfterFinalize(finalized.file.id),
          () => undefined
        )
        return { fileId, kind }
      }),
    pickFiles: (kind, onPicked) => {
      const input = document.createElement("input")
      input.type = "file"
      input.multiple = true
      if (pickerAccept[kind]) input.accept = pickerAccept[kind]
      input.addEventListener(
        "change",
        () => onPicked(input.files ? Array.from(input.files) : []),
        { once: true }
      )
      input.click()
    },
    clearUpload: (fileId) => clearUploadEntry(store, fileId),
    releaseUpload: releaseIfReady,
    refreshMedia: async () => {
      await refreshMediaSession(queryClient)
    },
    onFileIdChange: (listener) => {
      idListeners.add(listener)
      return () => idListeners.delete(listener)
    },
  }
}

export { createFileBridge }
export type { FileBridgeOptions }

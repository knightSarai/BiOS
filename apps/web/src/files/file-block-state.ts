import type { FileDetail } from "@/data/types"
import type { FileBlockState } from "@/editor/file-bridge"
import type { FileUploadEntry } from "./upload-store"

type FileUrls = Pick<FileBlockState, "openUrl" | "downloadUrl"> & {
  remoteUrl: string | null
}

const NO_URLS: FileUrls = { openUrl: null, downloadUrl: null, remoteUrl: null }

const fileBlockState = (
  upload: FileUploadEntry | undefined,
  file: FileDetail | null | undefined,
  urls: FileUrls
): FileBlockState => {
  const meta = {
    filename: file?.filename ?? upload?.filename ?? "",
    mimeType: file?.mimeType ?? upload?.mimeType ?? "",
    sizeBytes: file?.sizeBytes ?? upload?.sizeBytes ?? null,
    width: file?.width ?? upload?.width ?? null,
    height: file?.height ?? upload?.height ?? null,
    thumbhash: file?.thumbhash ?? upload?.thumbhash ?? null,
  }
  const ready = file !== null && file !== undefined
  const previewUrl = upload?.objectUrl ?? (ready ? urls.remoteUrl : null)
  const links = ready
    ? { openUrl: urls.openUrl, downloadUrl: urls.downloadUrl }
    : { openUrl: null, downloadUrl: null }

  if (upload && upload.status !== "ready") {
    return {
      ...meta,
      ...links,
      status: upload.status,
      progress: upload.progress,
      error: upload.error ?? null,
      previewUrl: upload.objectUrl,
      retry: upload.retry ?? null,
    }
  }
  return {
    ...meta,
    ...links,
    status: ready ? "ready" : file === null && !upload ? "missing" : "loading",
    progress: 100,
    error: null,
    previewUrl,
    retry: null,
  }
}

export { fileBlockState, NO_URLS }
export type { FileUrls }

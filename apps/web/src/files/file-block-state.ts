import type { UtcDatetime } from "@knight-os/core/datetime"
import { isStalledPendingFile } from "@knight-os/data/domain"
import type { FileDetail } from "@/data/types"
import type { FileBlockState } from "@/editor/file-bridge"
import { isPreviewableImageSize } from "./image-meta"
import type { FileUploadEntry } from "./upload-store"

type FileUrls = Pick<FileBlockState, "openUrl" | "downloadUrl"> & {
  remoteUrl: string | null
}

const NO_URLS: FileUrls = { openUrl: null, downloadUrl: null, remoteUrl: null }

const fileBlockState = (
  upload: FileUploadEntry | undefined,
  file: FileDetail | null | undefined,
  urls: FileUrls,
  current: UtcDatetime
): FileBlockState => {
  const meta = {
    filename: file?.filename ?? upload?.filename ?? "",
    mimeType: file?.mimeType ?? upload?.mimeType ?? "",
    sizeBytes: file?.sizeBytes ?? upload?.sizeBytes ?? null,
    width: file?.width ?? upload?.width ?? null,
    height: file?.height ?? upload?.height ?? null,
    thumbhash: file?.thumbhash ?? upload?.thumbhash ?? null,
  }
  const fileReady = file?.status === "ready"
  const links = fileReady
    ? { openUrl: urls.openUrl, downloadUrl: urls.downloadUrl }
    : { openUrl: null, downloadUrl: null }
  const settled = { progress: 100, error: null, retry: null }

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
  // The server copy takes over as soon as it can be shown; the local one fills in until then.
  // A picture too large to decode safely is never fetched inline, only opened or downloaded.
  if (upload || fileReady) {
    const remoteUrl =
      fileReady && isPreviewableImageSize(meta.width, meta.height) ? urls.remoteUrl : null
    return {
      ...meta,
      ...links,
      ...settled,
      status: "ready",
      previewUrl: remoteUrl ?? upload?.objectUrl ?? null,
    }
  }
  // Someone else's upload still on its way: the row exists, the bytes don't yet.
  if (file?.status === "pending" && !isStalledPendingFile(file, current)) {
    return { ...meta, ...links, ...settled, status: "pending", previewUrl: null }
  }
  return {
    ...meta,
    ...links,
    ...settled,
    status: file === undefined ? "loading" : "missing",
    previewUrl: null,
  }
}

export { fileBlockState, NO_URLS }
export type { FileUrls }

import { describe, expect, it, vi } from "vitest"
import type { FileDetail } from "@/data/types"
import { fileBlockState, NO_URLS } from "./file-block-state"
import type { FileUploadEntry } from "./upload-store"

const urls = {
  remoteUrl: "http://uploads.localhost:3001/f/ws/f-1/photo.png",
  openUrl: "http://uploads.localhost:3001/f/ws/f-1/photo.png",
  downloadUrl: "http://uploads.localhost:3001/f/ws/f-1/photo.png?download=1",
}

const upload = (change: Partial<FileUploadEntry> = {}): FileUploadEntry => ({
  fileId: "f-1",
  filename: "photo.png",
  mimeType: "image/png",
  sizeBytes: 2048,
  status: "uploading",
  progress: 40,
  objectUrl: "blob:local",
  width: 640,
  height: 480,
  thumbhash: "local-hash",
  ...change,
})

const file = {
  id: "f-1",
  filename: "photo.png",
  mimeType: "image/png",
  sizeBytes: 2000,
  width: 800,
  height: 600,
  thumbhash: "server-hash",
} as FileDetail

describe("fileBlockState", () => {
  it("shows the local copy and progress while uploading, with no server links", () => {
    expect(fileBlockState(upload(), null, urls)).toMatchObject({
      status: "uploading",
      progress: 40,
      previewUrl: "blob:local",
      width: 640,
      openUrl: null,
      downloadUrl: null,
    })
  })

  it("offers retry on a failed upload", () => {
    const retry = vi.fn()
    const state = fileBlockState(
      upload({ status: "error", error: "Refused", retry }),
      null,
      urls
    )
    expect(state).toMatchObject({ status: "error", error: "Refused" })
    state.retry?.()
    expect(retry).toHaveBeenCalled()
  })

  it("prefers the stored row and keeps the local copy once the upload is done", () => {
    expect(fileBlockState(upload({ status: "ready" }), file, urls)).toMatchObject({
      status: "ready",
      previewUrl: "blob:local",
      width: 800,
      thumbhash: "server-hash",
      downloadUrl: urls.downloadUrl,
    })
  })

  it("uses the server copy for a file uploaded elsewhere", () => {
    expect(fileBlockState(undefined, file, urls)).toMatchObject({
      status: "ready",
      previewUrl: urls.remoteUrl,
      openUrl: urls.openUrl,
    })
  })

  it("waits for the media session before pointing at the files host", () => {
    expect(fileBlockState(undefined, file, NO_URLS)).toMatchObject({
      status: "ready",
      previewUrl: null,
      openUrl: null,
    })
  })

  it("tells loading apart from a file that is gone", () => {
    expect(fileBlockState(undefined, undefined, NO_URLS).status).toBe("loading")
    expect(fileBlockState(undefined, null, NO_URLS).status).toBe("missing")
  })
})

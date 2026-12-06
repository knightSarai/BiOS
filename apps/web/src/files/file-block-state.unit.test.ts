import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { UPLOAD_URL_TTL_SECONDS } from "@knight-os/data/domain"
import { describe, expect, it, vi } from "vitest"
import { pollIntervalOf } from "@/data/file-queries"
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
  cancel: () => {},
  ...change,
})

const at = parseUtc(now())

const file = {
  id: "f-1",
  updatedAt: at,
  filename: "photo.png",
  mimeType: "image/png",
  sizeBytes: 2000,
  width: 800,
  height: 600,
  thumbhash: "server-hash",
  status: "ready",
} as FileDetail

const pendingFile = {
  ...file,
  status: "pending",
  width: null,
  height: null,
} as FileDetail

describe("fileBlockState", () => {
  it("shows the local copy and progress while uploading, with no server links", () => {
    expect(fileBlockState(upload(), null, urls, at)).toMatchObject({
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
      urls,
      at
    )
    expect(state).toMatchObject({ status: "error", error: "Refused" })
    state.retry?.()
    expect(retry).toHaveBeenCalled()
  })

  it("prefers the stored row and the server copy once the upload is done", () => {
    expect(
      fileBlockState(upload({ status: "ready" }), file, urls, at)
    ).toMatchObject({
      status: "ready",
      previewUrl: urls.remoteUrl,
      width: 800,
      thumbhash: "server-hash",
      downloadUrl: urls.downloadUrl,
    })
  })

  it("keeps the local copy until the media session can point at the server", () => {
    expect(
      fileBlockState(upload({ status: "ready" }), file, NO_URLS, at)
    ).toMatchObject({
      status: "ready",
      previewUrl: "blob:local",
    })
  })

  it("shows a collaborator's unfinished upload as pending, not missing", () => {
    expect(fileBlockState(undefined, pendingFile, urls, at)).toMatchObject({
      status: "pending",
      previewUrl: null,
      openUrl: null,
      downloadUrl: null,
    })
  })

  it("uses the server copy for a file uploaded elsewhere", () => {
    expect(fileBlockState(undefined, file, urls, at)).toMatchObject({
      status: "ready",
      previewUrl: urls.remoteUrl,
      openUrl: urls.openUrl,
    })
  })

  it("never loads an 80-megapixel image inline, keeping Open and Download", () => {
    const huge = { ...file, width: 10_000, height: 8_000, thumbhash: null } as FileDetail
    expect(fileBlockState(undefined, huge, urls, at)).toMatchObject({
      status: "ready",
      previewUrl: null,
      width: 10_000,
      height: 8_000,
      openUrl: urls.openUrl,
      downloadUrl: urls.downloadUrl,
    })
    expect(
      fileBlockState(upload({ status: "ready", objectUrl: null }), huge, urls, at)
    ).toMatchObject({ previewUrl: null, openUrl: urls.openUrl })
  })

  it("never loads an image wider than 65,535 px inline, keeping Open and Download", () => {
    const wide = { ...file, width: 70_000, height: 2_000, thumbhash: null } as FileDetail
    expect(fileBlockState(undefined, wide, urls, at)).toMatchObject({
      status: "ready",
      previewUrl: null,
      width: 70_000,
      height: 2_000,
      openUrl: urls.openUrl,
      downloadUrl: urls.downloadUrl,
    })
  })

  it("waits for the media session before pointing at the files host", () => {
    expect(fileBlockState(undefined, file, NO_URLS, at)).toMatchObject({
      status: "ready",
      previewUrl: null,
      openUrl: null,
    })
  })

  it("tells loading apart from a file that is gone", () => {
    expect(fileBlockState(undefined, undefined, NO_URLS, at).status).toBe(
      "loading"
    )
    expect(fileBlockState(undefined, null, NO_URLS, at).status).toBe("missing")
  })

  it("stops treating a pending row as on its way once its upload URL has long expired", () => {
    const later = addSeconds(at, UPLOAD_URL_TTL_SECONDS + 1)
    expect(fileBlockState(undefined, pendingFile, urls, later).status).toBe(
      "missing"
    )
  })
})

describe("pollIntervalOf", () => {
  it("polls a pending row until it stalls", () => {
    expect(pollIntervalOf(pendingFile, 1)).toBe(2000)
    expect(
      pollIntervalOf(
        {
          ...pendingFile,
          updatedAt: addSeconds(at, -UPLOAD_URL_TTL_SECONDS - 1),
        },
        1
      )
    ).toBe(false)
    expect(pollIntervalOf(file, 1)).toBe(false)
  })

  it("asks again for a missing file a few times, then gives up", () => {
    expect(pollIntervalOf(null, 1)).toBe(2000)
    expect(pollIntervalOf(null, 5)).toBe(2000)
    expect(pollIntervalOf(null, 6)).toBe(false)
    expect(pollIntervalOf(undefined, 0)).toBe(false)
  })
})

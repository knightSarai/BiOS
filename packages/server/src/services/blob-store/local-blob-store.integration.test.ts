import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createLocalBlobStore,
  receiveLocalUpload,
  UploadSizeMismatchError,
  verifyLocalUploadToken,
} from "./local-blob-store"
import {
  BlobAlreadyExistsError,
  BlobNotFoundError,
  BlobTooLargeError,
  InvalidBlobKeyError,
} from "./types"

const SECRET = "local-blob-store-test-secret"
const KEY = "ws-workspace-1/0193a8d2-7b6c-7def-8abc-0123456789ab"

afterEach(() => {
  vi.useRealTimers()
})

const newStore = () =>
  createLocalBlobStore({
    dir: join(mkdtempSync(join(tmpdir(), "knight-os-blobs-")), "blobs"),
    secret: SECRET,
    uploadBaseUrl: "http://uploads.bios.localhost:3001/",
  })

const bytes = (text: string) => new TextEncoder().encode(text)

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(bytes(chunk))
      controller.close()
    },
  })

const tokenOf = (url: string) => url.split("/").at(-1)!

const upload = async (
  store: ReturnType<typeof newStore>,
  key: string,
  content: string,
  contentType = "text/plain"
) => {
  const prepared = await store.preparePut({
    key,
    contentType,
    contentLength: bytes(content).length,
    expiresInSeconds: 60,
  })
  const payload = verifyLocalUploadToken(tokenOf(prepared.url), SECRET)
  if (!payload) throw new Error("Upload token did not verify")
  return receiveLocalUpload(store.dir, payload, bytes(content))
}

const readText = async (stream: ReadableStream<Uint8Array>) =>
  new Response(stream).text()

describe("LocalBlobStore", () => {
  it("runs the presigned PUT flow and reads the blob back", async () => {
    const store = newStore()
    const prepared = await store.preparePut({
      key: KEY,
      contentType: "image/png",
      contentLength: 11,
      expiresInSeconds: 900,
    })

    expect(prepared.url).toMatch(
      /^http:\/\/uploads\.bios\.localhost:3001\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
    )
    expect(prepared.headers).toEqual({ "content-type": "image/png" })
    const payload = verifyLocalUploadToken(tokenOf(prepared.url), SECRET)
    expect(payload).toMatchObject({ key: KEY, contentType: "image/png", contentLength: 11 })

    await receiveLocalUpload(store.dir, payload!, streamOf("hello ", "world"))

    expect(await store.head(KEY)).toEqual({ sizeBytes: 11, contentType: "image/png", ready: false })
    const stream = await store.getStream(KEY)
    expect(stream).toMatchObject({ sizeBytes: 11, contentType: "image/png", ready: false })
    expect(await readText(stream!.body)).toBe("hello world")
  })

  it("streams a blob larger than one read chunk intact", async () => {
    const store = newStore()
    const content = "0123456789abcdef".repeat(12_800)
    await upload(store, KEY, content, "application/octet-stream")

    const stream = await store.getStream(KEY)
    expect(stream?.sizeBytes).toBe(content.length)
    expect(await readText(stream!.body)).toBe(content)
  })

  it("rejects an upload token that expired, was tampered with or uses another secret", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime("2026-12-06T10:00:00.000Z")
    const store = newStore()
    const prepared = await store.preparePut({
      key: KEY,
      contentType: "text/plain",
      contentLength: 3,
      expiresInSeconds: 60,
    })
    const token = tokenOf(prepared.url)

    expect(verifyLocalUploadToken(token, "another-secret")).toBeNull()
    expect(verifyLocalUploadToken(`${token}x`, SECRET)).toBeNull()
    vi.setSystemTime("2026-12-06T10:01:00.000Z")
    expect(verifyLocalUploadToken(token, SECRET)).toBeNull()
  })

  it("enforces the exact prepared byte count without leaving partial files", async () => {
    const store = newStore()
    const payload = { key: KEY, contentType: "text/plain", contentLength: 5, exp: 0 }

    await expect(receiveLocalUpload(store.dir, payload, bytes("toolong"))).rejects.toBeInstanceOf(
      UploadSizeMismatchError
    )
    await expect(receiveLocalUpload(store.dir, payload, streamOf("ab", "cd"))).rejects.toBeInstanceOf(
      UploadSizeMismatchError
    )
    expect(await store.head(KEY)).toBeNull()
    expect(readdirSync(join(store.dir, "ws-workspace-1"))).toEqual([])
  })

  it("refuses to overwrite a stored blob or its metadata and leaves no temp files", async () => {
    const store = newStore()
    await upload(store, KEY, "first", "image/png")

    await expect(upload(store, KEY, "evil!", "image/png")).rejects.toBeInstanceOf(
      BlobAlreadyExistsError
    )
    await expect(upload(store, KEY, "<html>", "text/html")).rejects.toBeInstanceOf(
      BlobAlreadyExistsError
    )

    expect(await store.head(KEY)).toEqual({ sizeBytes: 5, contentType: "image/png", ready: false })
    expect(await readText((await store.getStream(KEY))!.body)).toBe("first")
    expect(readdirSync(join(store.dir, "ws-workspace-1")).sort()).toEqual([
      "0193a8d2-7b6c-7def-8abc-0123456789ab",
      "0193a8d2-7b6c-7def-8abc-0123456789ab.meta.json",
    ])
  })

  it("marks a blob ready only once finalize commits its verified type and filename", async () => {
    const store = newStore()
    await upload(store, KEY, "%PDF-", "image/png")

    await store.finalize(KEY, { contentType: "application/pdf", filename: "Résumé 2026.pdf" })

    const finalized = { sizeBytes: 5, contentType: "application/pdf", filename: "Résumé 2026.pdf" }
    expect(await store.head(KEY)).toEqual({ ...finalized, ready: true })
    const stream = await store.getStream(KEY)
    expect(stream).toMatchObject({ ...finalized, ready: true })
    expect(await readText(stream!.body)).toBe("%PDF-")
    expect(readdirSync(join(store.dir, "ws-workspace-1")).sort()).toEqual([
      "0193a8d2-7b6c-7def-8abc-0123456789ab",
      "0193a8d2-7b6c-7def-8abc-0123456789ab.meta.json",
    ])
  })

  it("keeps a finalized blob ready when a replayed upload is refused", async () => {
    const store = newStore()
    await upload(store, KEY, "first", "image/png")
    await store.finalize(KEY, { contentType: "image/png", filename: "a.png" })

    await expect(upload(store, KEY, "<html>", "text/html")).rejects.toBeInstanceOf(
      BlobAlreadyExistsError
    )

    expect(await store.head(KEY)).toEqual({
      sizeBytes: 5,
      contentType: "image/png",
      filename: "a.png",
      ready: true,
    })
  })

  it("refuses to finalize a blob that never arrived", async () => {
    const store = newStore()
    await expect(
      store.finalize(KEY, { contentType: "image/png", filename: "a.png" })
    ).rejects.toBeInstanceOf(BlobNotFoundError)
    await expect(
      store.finalize("../escape", { contentType: "image/png", filename: "a.png" })
    ).rejects.toBeInstanceOf(InvalidBlobKeyError)
    expect(existsSync(join(store.dir, `${KEY}.meta.json`))).toBe(false)
  })

  it("forgets finalized metadata when the key is deleted and stored again", async () => {
    const store = newStore()
    await upload(store, KEY, "first", "image/png")
    await store.finalize(KEY, { contentType: "image/png", filename: "a.png" })
    await store.delete(KEY)
    await upload(store, KEY, "again", "text/plain")

    expect(await store.head(KEY)).toEqual({ sizeBytes: 5, contentType: "text/plain", ready: false })
  })

  it("lets exactly one of two concurrent uploads to the same key win", async () => {
    const store = newStore()
    const results = await Promise.allSettled([
      upload(store, KEY, "aaaaa"),
      upload(store, KEY, "bbbbb"),
    ])

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    const rejected = results.find((result) => result.status === "rejected")
    expect(rejected?.reason).toBeInstanceOf(BlobAlreadyExistsError)
    expect(["aaaaa", "bbbbb"]).toContain(await readText((await store.getStream(KEY))!.body))
  })

  it("keeps a key writable after a failed first upload", async () => {
    const store = newStore()
    const payload = { key: KEY, contentType: "text/plain", contentLength: 5, exp: 0 }

    await expect(receiveLocalUpload(store.dir, payload, streamOf("ab"))).rejects.toBeInstanceOf(
      UploadSizeMismatchError
    )
    await receiveLocalUpload(store.dir, payload, bytes("hello"))

    expect(await readText((await store.getStream(KEY))!.body)).toBe("hello")
  })

  it("can store a key again after it was deleted", async () => {
    const store = newStore()
    await upload(store, KEY, "first")
    await store.delete(KEY)
    await upload(store, KEY, "again")

    expect(await readText((await store.getStream(KEY))!.body)).toBe("again")
  })

  it.each([
    "../escape",
    "ws-1/../../escape",
    "/etc/passwd",
    "ws-1/./file",
    "ws-1/.hidden",
    "ws-1//file",
    "ws-1/file\0",
    "ws-1/fi le",
    "ws-1\\file",
    "ws-1/file.meta.json",
    "",
  ])("rejects the unsafe key %j", async (key) => {
    const store = newStore()
    await expect(
      store.preparePut({ key, contentType: "text/plain", contentLength: 1, expiresInSeconds: 60 })
    ).rejects.toBeInstanceOf(InvalidBlobKeyError)
    await expect(store.head(key)).rejects.toBeInstanceOf(InvalidBlobKeyError)
    await expect(
      receiveLocalUpload(store.dir, { key, contentType: "text/plain", contentLength: 1, exp: 0 }, bytes("x"))
    ).rejects.toBeInstanceOf(InvalidBlobKeyError)
    await expect(store.delete(key)).rejects.toBeInstanceOf(InvalidBlobKeyError)
  })

  it("reads inclusive byte ranges", async () => {
    const store = newStore()
    await upload(store, KEY, "0123456789")

    expect(new TextDecoder().decode((await store.readRange(KEY, 0, 3))!)).toBe("0123")
    expect(new TextDecoder().decode((await store.readRange(KEY, 4, 4))!)).toBe("4")
    expect(new TextDecoder().decode((await store.readRange(KEY, 6, 4095))!)).toBe("6789")
    expect(await store.readRange(KEY, 10, 20)).toBeNull()
    expect(await store.readRange("ws-workspace-1/missing", 0, 10)).toBeNull()
  })

  it("returns bytes under the cap and refuses larger blobs", async () => {
    const store = newStore()
    await upload(store, KEY, "0123456789")

    expect(new TextDecoder().decode((await store.getBytes(KEY, { maxBytes: 10 }))!)).toBe(
      "0123456789"
    )
    await expect(store.getBytes(KEY, { maxBytes: 9 })).rejects.toBeInstanceOf(BlobTooLargeError)
    expect(await store.getBytes("ws-workspace-1/missing", { maxBytes: 10 })).toBeNull()
  })

  it("answers null for a missing blob", async () => {
    const store = newStore()
    expect(await store.head(KEY)).toBeNull()
    expect(await store.getStream(KEY)).toBeNull()
  })

  it("deletes the blob and its metadata idempotently", async () => {
    const store = newStore()
    await upload(store, KEY, "bye")
    const blobPath = join(store.dir, KEY)
    expect(existsSync(`${blobPath}.meta.json`)).toBe(true)

    await store.delete(KEY)
    await store.delete(KEY)

    expect(existsSync(blobPath)).toBe(false)
    expect(existsSync(`${blobPath}.meta.json`)).toBe(false)
    expect(await store.head(KEY)).toBeNull()
  })
})

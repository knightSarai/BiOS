import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { QueryClient } from "@tanstack/react-query"
import { TRPCClientError } from "@trpc/client"
import { createStore } from "jotai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type PrepareInput = { id: string; sizeBytes: number }

const trpc = vi.hoisted(() => ({
  prepare: vi.fn<(input: PrepareInput) => unknown>(),
  finalize: vi.fn(),
}))

vi.mock("@/trpc/client", () => ({
  trpcClient: {
    files: {
      prepareUpload: { mutate: trpc.prepare },
      finalizeUpload: { mutate: trpc.finalize },
    },
  },
}))

const { clearUploadEntry, fileUploadsAtom, uploadFile } = await import("./upload-store")

// One XMLHttpRequest per PUT, answered by the test with a status or a network failure.
class FakeRequest {
  static sent: FakeRequest[] = []
  static answer: (request: FakeRequest) => number | "network" | "hold" = () => 200
  status = 0
  url = ""
  headers: Record<string, string> = {}
  aborted = false
  private listeners = new Map<string, Array<() => void>>()
  upload = { addEventListener: () => {} }

  open(_method: string, url: string) {
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  send() {
    FakeRequest.sent.push(this)
    queueMicrotask(() => {
      if (this.aborted) return
      const answer = FakeRequest.answer(this)
      if (answer === "hold") return
      if (answer === "network") return this.fire("error")
      this.status = answer
      this.fire("load")
    })
  }
  abort() {
    this.aborted = true
    this.fire("abort")
  }
  private fire(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }
}

const conflict = () =>
  TRPCClientError.from({
    error: { message: "Taken", code: -32603, data: { code: "CONFLICT", httpStatus: 409 } },
  })

const badRequest = () =>
  TRPCClientError.from({
    error: {
      message: "File is larger than 10 bytes",
      code: -32600,
      data: { code: "BAD_REQUEST", httpStatus: 400 },
    },
  })

const preparedFor = (input: PrepareInput, ttlSeconds = 900) => ({
  fileId: input.id,
  storageKey: `ws-1/${input.id}`,
  uploadUrl: `/api/files/upload/${input.id}`,
  method: "PUT" as const,
  headers: { "content-type": "text/plain", "if-none-match": "*" },
  expiresAt: addSeconds(parseUtc(now()), ttlSeconds),
})

const finalizedFor = (input: { fileId: string }, attached = false) => ({
  file: { id: input.fileId, status: "ready" },
  attached,
})

const textFile = () => new File(["hello"], "notes.txt", { type: "text/plain" })
const imageFile = () =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "photo.png", { type: "image/png" })

const u32be = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
]

// A few dozen bytes can declare a picture far too large to decode.
const pngDeclaring = (width: number, height: number) =>
  new File(
    [
      new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ...u32be(13),
        0x49, 0x48, 0x44, 0x52,
        ...u32be(width),
        ...u32be(height),
        8, 6, 0, 0, 0,
      ]),
    ],
    "bomb.png",
    { type: "image/png" }
  )

const start = (file = textFile(), extra: Partial<Parameters<typeof uploadFile>[0]> = {}) => {
  const store = createStore()
  const queryClient = new QueryClient()
  const upload = uploadFile({ store, queryClient, workspaceSlug: "home", file, ...extra })
  return { store, upload, entry: (id = upload.fileId) => store.get(fileUploadsAtom)[id] }
}

const settled = (promise: Promise<unknown>) => promise.then(() => "ok", () => "failed")

beforeEach(() => {
  FakeRequest.sent = []
  FakeRequest.answer = () => 200
  vi.stubGlobal("XMLHttpRequest", FakeRequest)
  trpc.prepare.mockReset().mockImplementation((input: PrepareInput) => preparedFor(input))
  trpc.finalize.mockReset().mockImplementation((input: { fileId: string }) => finalizedFor(input))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("uploadFile", () => {
  it("sends every prepared header with the PUT, If-None-Match included", async () => {
    const { upload, entry } = start()

    await upload.done

    expect(FakeRequest.sent[0]?.headers).toEqual({
      "content-type": "text/plain",
      "if-none-match": "*",
    })
    expect(entry()?.status).toBe("ready")
  })

  it("asks for the same id again after a lost prepare response", async () => {
    trpc.prepare.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const { upload, entry } = start()

    expect(await settled(upload.done)).toBe("failed")
    expect(entry()?.status).toBe("error")
    entry()?.retry?.()
    await vi.waitFor(() => expect(entry()?.status).toBe("ready"))

    const ids = trpc.prepare.mock.calls.map(([input]) => input.id)
    expect(ids).toEqual([upload.fileId, upload.fileId])
  })

  it("moves to a fresh id when the server says the id is taken", async () => {
    trpc.prepare.mockRejectedValueOnce(conflict())
    const moved = vi.fn()
    const { upload, store } = start(textFile(), { onFileIdChange: moved })

    await upload.done

    const [from, to] = moved.mock.calls[0] as [string, string]
    expect(from).toBe(upload.fileId)
    expect(to).not.toBe(from)
    expect(trpc.finalize).toHaveBeenCalledWith(expect.objectContaining({ fileId: to }), expect.anything())
    expect(Object.keys(store.get(fileUploadsAtom))).toEqual([to])
  })

  it("re-prepares an expired URL for the same id", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    trpc.prepare.mockImplementationOnce((input: PrepareInput) => preparedFor(input, 10))
    FakeRequest.answer = () => "network"
    const { upload, entry } = start()

    expect(await settled(upload.done)).toBe("failed")
    FakeRequest.answer = () => 200
    entry()?.retry?.()
    await vi.waitFor(() => expect(entry()?.status).toBe("ready"))

    expect(trpc.prepare).toHaveBeenCalledTimes(2)
    expect(trpc.prepare.mock.calls[1]?.[0]).toMatchObject({ id: upload.fileId })
  })

  it("retries a PUT refused with 409 instead of treating the bytes as stored", async () => {
    let attempt = 0
    FakeRequest.answer = () => (attempt++ === 0 ? 409 : 204)
    const { upload, entry } = start()

    expect(await settled(upload.done)).toBe("failed")
    expect(trpc.finalize).not.toHaveBeenCalled()
    expect(entry()?.retry).toBeTypeOf("function")
    entry()?.retry?.()
    await vi.waitFor(() => expect(entry()?.status).toBe("ready"))
    expect(FakeRequest.sent).toHaveLength(2)
    expect(trpc.finalize).toHaveBeenCalledTimes(1)
  })

  it("starts over on a fresh id when bytes found already stored fail finalize", async () => {
    FakeRequest.answer = () => 412
    trpc.finalize.mockRejectedValueOnce(badRequest())
    const moved = vi.fn()
    const { upload, store } = start(textFile(), { onFileIdChange: moved })

    expect(await settled(upload.done)).toBe("failed")
    const failed = store.get(fileUploadsAtom)[upload.fileId]
    expect(failed?.status).toBe("error")
    FakeRequest.answer = () => 204
    failed?.retry?.()

    await vi.waitFor(() => expect(moved).toHaveBeenCalledTimes(1))
    const [from, to] = moved.mock.calls[0] as [string, string]
    expect(from).toBe(upload.fileId)
    await vi.waitFor(() => expect(store.get(fileUploadsAtom)[to]?.status).toBe("ready"))
    expect(trpc.prepare.mock.calls.map(([input]) => input.id)).toEqual([from, to])
    expect(FakeRequest.sent).toHaveLength(2)
    expect(trpc.finalize).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileId: to }),
      expect.anything()
    )
  })

  it("finalizes when a retried PUT finds the bytes already stored", async () => {
    let attempt = 0
    FakeRequest.answer = () => (attempt++ === 0 ? "network" : 412)
    const { upload, entry } = start()

    expect(await settled(upload.done)).toBe("failed")
    entry()?.retry?.()
    await vi.waitFor(() => expect(entry()?.status).toBe("ready"))
    expect(trpc.finalize).toHaveBeenCalledTimes(1)
  })

  it("offers no retry for a file the server refuses by size", async () => {
    trpc.prepare.mockRejectedValueOnce(badRequest())
    const { upload, entry } = start()

    expect(await settled(upload.done)).toBe("failed")
    expect(entry()).toMatchObject({ status: "error", error: "File is larger than 10 bytes" })
    expect(entry()?.retry).toBeUndefined()
  })

  it("aborts the PUT in flight and forgets the entry when cleared", async () => {
    FakeRequest.answer = () => "hold"
    const revoke = vi.spyOn(URL, "revokeObjectURL")
    const { upload, store, entry } = start(imageFile())
    await vi.waitFor(() => expect(entry()?.objectUrl).toBeTruthy())
    const objectUrl = entry()?.objectUrl
    await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(1))

    clearUploadEntry(store, upload.fileId)

    expect(await settled(upload.done)).toBe("failed")
    expect(FakeRequest.sent[0]?.aborted).toBe(true)
    expect(entry()).toBeUndefined()
    expect(trpc.finalize).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledWith(objectUrl)
  })

  it("releases a failed upload's file and preview when it is dismissed", async () => {
    FakeRequest.answer = () => 500
    const revoke = vi.spyOn(URL, "revokeObjectURL")
    const { upload, store, entry } = start(imageFile())

    expect(await settled(upload.done)).toBe("failed")
    const objectUrl = entry()?.objectUrl
    expect(objectUrl).toBeTruthy()
    expect(entry()?.retry).toBeTypeOf("function")
    clearUploadEntry(store, upload.fileId)

    expect(entry()).toBeUndefined()
    expect(revoke).toHaveBeenCalledWith(objectUrl)
  })

  it("reports an upload its owner could no longer take", async () => {
    trpc.finalize.mockImplementation((input: { fileId: string }) => finalizedFor(input, false))
    const { upload, entry } = start(textFile(), {
      attachToOwner: { kind: "document", id: "doc-1" },
    })

    await upload.done

    expect(entry()).toMatchObject({ status: "error" })
    expect(entry()?.retry).toBeUndefined()
  })

  it("clears a tray upload when its retried finalize finds the link already made", async () => {
    trpc.finalize
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation((input: { fileId: string }) => finalizedFor(input, true))
    const { upload, entry } = start(textFile(), {
      attachToOwner: { kind: "document", id: "doc-1" },
    })

    expect(await settled(upload.done)).toBe("failed")
    expect(entry()?.status).toBe("error")
    entry()?.retry?.()

    await vi.waitFor(() => expect(entry()).toBeUndefined())
    expect(trpc.finalize).toHaveBeenCalledTimes(2)
    expect(FakeRequest.sent).toHaveLength(1)
  })

  it("never makes a preview of an image too large to decode", async () => {
    const create = vi.spyOn(URL, "createObjectURL")
    const { upload, entry } = start(pngDeclaring(10_000, 10_000))

    await upload.done

    expect(entry()).toMatchObject({ objectUrl: null, width: 10_000, height: 10_000 })
    expect(create).not.toHaveBeenCalled()
  })
})

import { Readable } from "node:stream"
import { S3Client } from "@aws-sdk/client-s3"
import { describe, expect, it } from "vitest"
import { createS3BlobStore } from "./s3-blob-store"
import { BlobNotFoundError, BlobTooLargeError } from "./types"

const BUCKET = "bios-files"
const KEY = "ws-workspace-1/0193a8d2-7b6c-7def-8abc-0123456789ab"

type StoredObject = { body: Uint8Array; contentType: string }

type FakeRequest = {
  method: string
  path: string
  headers: Record<string, string>
}

const xmlError = (code: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`

const response = (
  statusCode: number,
  headers: Record<string, string> = {},
  body: Uint8Array | string = new Uint8Array()
) => ({
  response: {
    statusCode,
    headers,
    body: Readable.from([typeof body === "string" ? Buffer.from(body) : Buffer.from(body)]),
  },
})

// Plays the bucket over the SDK's own request pipeline, so parsing and errors are the real ones.
const fakeBucket = (objects: Map<string, StoredObject>) => {
  const requests: FakeRequest[] = []
  const handle = (request: FakeRequest) => {
    requests.push(request)
    const key = decodeURIComponent(request.path.replace(`/${BUCKET}/`, ""))
    const object = objects.get(key)
    if (request.method === "DELETE") {
      objects.delete(key)
      return response(204)
    }
    if (!object) {
      return request.method === "HEAD"
        ? response(404)
        : response(404, { "content-type": "application/xml" }, xmlError("NoSuchKey"))
    }
    const total = object.body.length
    if (request.method === "HEAD") {
      return response(200, {
        "content-length": String(total),
        "content-type": object.contentType,
      })
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "")
    if (range) {
      const start = Number(range[1])
      const end = Math.min(Number(range[2]), total - 1)
      if (start >= total) {
        return response(416, { "content-type": "application/xml" }, xmlError("InvalidRange"))
      }
      const part = object.body.subarray(start, end + 1)
      return response(
        206,
        {
          "content-length": String(part.length),
          "content-range": `bytes ${start}-${end}/${total}`,
          "content-type": object.contentType,
        },
        part
      )
    }
    return response(
      200,
      { "content-length": String(total), "content-type": object.contentType },
      object.body
    )
  }
  return { requests, handle }
}

const setup = (initial: Record<string, string> = {}) => {
  const objects = new Map(
    Object.entries(initial).map(([key, text]) => [
      key,
      { body: new TextEncoder().encode(text), contentType: "text/plain" },
    ])
  )
  const bucket = fakeBucket(objects)
  const client = new S3Client({
    region: "auto",
    endpoint: "https://account.r2.example",
    forcePathStyle: true,
    credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 1,
    requestHandler: {
      handle: (request: FakeRequest) => Promise.resolve(bucket.handle(request)),
    },
  })
  const store = createS3BlobStore({
    bucket: BUCKET,
    region: "auto",
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    client,
  })
  return { store, objects, requests: bucket.requests }
}

const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null)

describe("S3BlobStore", () => {
  it("signs a create-only PUT and tells the client to send If-None-Match", async () => {
    const { store } = setup()

    const prepared = await store.preparePut({
      key: KEY,
      contentType: "image/png",
      contentLength: 11,
      expiresInSeconds: 900,
    })

    const url = new URL(prepared.url)
    const signed = url.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? []
    expect(signed).toEqual(
      expect.arrayContaining(["content-length", "content-type", "host", "if-none-match"])
    )
    expect([...url.searchParams.keys()].map((name) => name.toLowerCase())).not.toContain(
      "if-none-match"
    )
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900")
    expect(url.pathname).toBe(`/${BUCKET}/${KEY}`)
    expect(prepared.headers).toEqual({ "content-type": "image/png", "if-none-match": "*" })
  })

  it("heads an object and answers null when it is missing", async () => {
    const { store } = setup({ [KEY]: "hello world" })

    expect(await store.head(KEY)).toEqual({
      sizeBytes: 11,
      contentType: "text/plain",
      ready: false,
    })
    expect(await store.head("ws-workspace-1/missing")).toBeNull()
  })

  it("reads inclusive ranges and answers null past the end", async () => {
    const { store, requests } = setup({ [KEY]: "0123456789" })

    expect(text(await store.readRange(KEY, 0, 3))).toBe("0123")
    expect(text(await store.readRange(KEY, 6, 4095))).toBe("6789")
    expect(await store.readRange(KEY, 10, 20)).toBeNull()
    expect(await store.readRange("ws-workspace-1/missing", 0, 3)).toBeNull()
    expect(requests.at(0)?.headers.range).toBe("bytes=0-3")
  })

  it("streams a whole object or one byte range", async () => {
    const { store, requests } = setup({ [KEY]: "0123456789" })

    const whole = await store.getStream(KEY)
    expect(whole).toMatchObject({ sizeBytes: 10, contentType: "text/plain" })
    expect(await new Response(whole!.body).text()).toBe("0123456789")

    const part = await store.getStream(KEY, { start: 2, end: 5 })
    expect(part?.sizeBytes).toBe(4)
    expect(await new Response(part!.body).text()).toBe("2345")
    expect(requests.at(-1)?.headers.range).toBe("bytes=2-5")

    expect(await store.getStream(KEY, { start: 10, end: 12 })).toBeNull()
    expect(await store.getStream("ws-workspace-1/missing")).toBeNull()
    await expect(store.getStream(KEY, { start: 5, end: 2 })).rejects.toThrow("Invalid byte range")
  })

  it("returns bytes under the cap and refuses larger objects", async () => {
    const { store } = setup({ [KEY]: "0123456789" })

    expect(text(await store.getBytes(KEY, { maxBytes: 10 }))).toBe("0123456789")
    await expect(store.getBytes(KEY, { maxBytes: 9 })).rejects.toBeInstanceOf(BlobTooLargeError)
    expect(await store.getBytes("ws-workspace-1/missing", { maxBytes: 10 })).toBeNull()
  })

  it("deletes an object and treats a missing one as already gone", async () => {
    const { store, objects } = setup({ [KEY]: "bye" })

    await store.delete(KEY)
    await store.delete(KEY)

    expect(objects.has(KEY)).toBe(false)
  })
})
type SentRequest = { method: string; path: string; headers: Record<string, string> }
type FakeResponse = { statusCode: number; headers?: Record<string, string>; body?: string }

const storeAnswering = (answer: (request: SentRequest) => FakeResponse) => {
  const sent: SentRequest[] = []
  const client = new S3Client({
    region: "auto",
    endpoint: "https://account.r2.cloudflarestorage.test",
    forcePathStyle: true,
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-for-offline-signing" },
    requestHandler: {
      handle: async (request: SentRequest) => {
        sent.push(request)
        const response = answer(request)
        return {
          response: {
            statusCode: response.statusCode,
            headers: response.headers ?? {},
            body: Readable.from([Buffer.from(response.body ?? "")]),
          },
        }
      },
    },
  })
  const store = createS3BlobStore({
    bucket: "bios-files",
    region: "auto",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-for-offline-signing",
    client,
  })
  return { store, sent }
}

const COPY_RESULT = `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>`

describe("S3BlobStore.finalize", () => {
  it("replaces the object's metadata in place with the verified type and filename", async () => {
    const { store, sent } = storeAnswering(() => ({ statusCode: 200, body: COPY_RESULT }))

    await store.finalize(KEY, { contentType: "application/pdf", filename: "Résumé 2026.pdf" })

    expect(sent).toHaveLength(1)
    const [copy] = sent
    expect(copy).toMatchObject({ method: "PUT", path: `/bios-files/${KEY}` })
    expect(copy!.headers).toMatchObject({
      "x-amz-copy-source": `bios-files/${KEY}`,
      "x-amz-metadata-directive": "REPLACE",
      "content-type": "application/pdf",
      "x-amz-meta-ready": "1",
      "x-amz-meta-filename": "R%C3%A9sum%C3%A9%202026.pdf",
    })
    expect(Object.values(copy!.headers).every((value) => /^[\x20-\x7e]*$/.test(value))).toBe(true)
  })

  it("reports a missing object as not found", async () => {
    const { store } = storeAnswering(() => ({
      statusCode: 404,
      headers: { "content-type": "application/xml" },
      body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>`,
    }))

    await expect(
      store.finalize(KEY, { contentType: "image/png", filename: "a.png" })
    ).rejects.toBeInstanceOf(BlobNotFoundError)
  })
})

describe("S3BlobStore serving metadata", () => {
  const objectHeaders = (metadata: Record<string, string>) => ({
    "content-type": "application/pdf",
    "content-length": "5",
    ...Object.fromEntries(
      Object.entries(metadata).map(([name, value]) => [`x-amz-meta-${name}`, value])
    ),
  })

  it("reads ready and the decoded filename on head and getStream", async () => {
    const { store } = storeAnswering(() => ({
      statusCode: 200,
      headers: objectHeaders({ ready: "1", filename: "R%C3%A9sum%C3%A9%202026.pdf" }),
      body: "%PDF-",
    }))

    const expected = {
      sizeBytes: 5,
      contentType: "application/pdf",
      filename: "Résumé 2026.pdf",
      ready: true,
    }
    expect(await store.head(KEY)).toEqual(expected)
    const stream = await store.getStream(KEY)
    expect(stream).toMatchObject(expected)
    expect(await new Response(stream!.body).text()).toBe("%PDF-")
  })

  it("treats an unfinalized object as not ready", async () => {
    const { store } = storeAnswering(() => ({ statusCode: 200, headers: objectHeaders({}) }))

    expect(await store.head(KEY)).toEqual({
      sizeBytes: 5,
      contentType: "application/pdf",
      ready: false,
    })
  })

  it("drops a malformed filename instead of failing the request", async () => {
    const { store } = storeAnswering(() => ({
      statusCode: 200,
      headers: objectHeaders({ ready: "1", filename: "%E0%A4%A" }),
    }))

    expect(await store.head(KEY)).toEqual({
      sizeBytes: 5,
      contentType: "application/pdf",
      ready: true,
    })
  })
})

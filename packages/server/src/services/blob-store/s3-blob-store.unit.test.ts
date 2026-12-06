import { Readable } from "node:stream"
import { S3Client } from "@aws-sdk/client-s3"
import { describe, expect, it } from "vitest"
import { createS3BlobStore } from "./s3-blob-store"
import { BlobNotFoundError } from "./types"

const store = () =>
  createS3BlobStore({
    bucket: "bios-files",
    region: "auto",
    endpoint: "https://account.r2.cloudflarestorage.test",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-for-offline-signing",
  })

const prepare = () =>
  store().preparePut({
    key: "ws-workspace-1/0193a8d2-7b6c-7def-8abc-0123456789ab",
    contentType: "image/png",
    contentLength: 33,
    expiresInSeconds: 900,
  })

describe("S3BlobStore.preparePut", () => {
  it("signs If-None-Match: * so the bucket refuses a second write to the key", async () => {
    const prepared = await prepare()
    const url = new URL(prepared.url)

    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual([
      "content-length",
      "content-type",
      "host",
      "if-none-match",
    ])
    expect([...url.searchParams.keys()].map((name) => name.toLowerCase())).not.toContain(
      "if-none-match"
    )
  })

  it("tells the uploader to send every signed header it can set", async () => {
    const prepared = await prepare()

    expect(prepared.headers).toEqual({ "content-type": "image/png", "if-none-match": "*" })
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

const KEY = "ws-workspace-1/0193a8d2-7b6c-7def-8abc-0123456789ab"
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

import { describe, expect, it } from "vitest"
import { createS3BlobStore } from "./s3-blob-store"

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

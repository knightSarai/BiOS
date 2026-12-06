import { describe, expect, it } from "vitest"
import { readMcpRequestBody } from "./http"

const later = (ms: number) => new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms))

describe("readMcpRequestBody", () => {
  it("answers 413 at once even when the upload's cancel never settles", async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new Uint8Array(600))
        controller.enqueue(new Uint8Array(600))
      },
      cancel: () => {
        cancelled = true
        return new Promise<void>(() => undefined)
      },
    })
    const request = new Request("https://bios.test/api/mcp", { method: "POST", body, duplex: "half" })
    const read = await Promise.race([
      readMcpRequestBody(request, { maxBytes: 1024, signal: new AbortController().signal }),
      later(1000),
    ])
    expect(read).not.toBe("hung")
    if (read === "hung" || read.ok) throw new Error("Expected a refused body")
    expect(read.response.status).toBe(413)
    expect(cancelled).toBe(true)
  })
})

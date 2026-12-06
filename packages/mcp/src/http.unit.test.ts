import { describe, expect, it } from "vitest"
import { outcomeOf, readMcpRequestBody } from "./http"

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

describe("outcomeOf", () => {
  const fulfilled = (value: unknown): PromiseSettledResult<unknown> => ({ status: "fulfilled", value })
  const rejected: PromiseSettledResult<unknown> = { status: "rejected", reason: new Error("boom") }

  it("reports no tool call when none ran", () => {
    expect(outcomeOf([])).toBe("none")
  })

  it("reports a call that returned a result as completed", () => {
    expect(outcomeOf([fulfilled({ content: [] })])).toBe("completed")
    expect(outcomeOf([fulfilled({ isError: false })])).toBe("completed")
  })

  it("reports a call that returned an error result as failed", () => {
    expect(outcomeOf([fulfilled({ content: [] }), fulfilled({ isError: true })])).toBe("failed")
  })

  it("reports a call that threw as unknown, even beside an error result", () => {
    expect(outcomeOf([fulfilled({ isError: true }), rejected])).toBe("unknown")
  })
})

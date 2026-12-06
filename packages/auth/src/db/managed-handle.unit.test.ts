import { describe, expect, it } from "vitest"
import { createManagedHandle } from "./managed-handle"

type Source = { mode: "local" | "turso" }

const flakyHandle = (mode: Source["mode"]) => {
  let opens = 0
  const handle = createManagedHandle<Source, { expiresAt: null }>({
    resolveSource: () => ({ mode }),
    open: async () => {
      opens += 1
      if (opens === 1) throw new Error("cold open failed")
      return { expiresAt: null }
    },
    close: () => undefined,
    shouldBackoff: (source) => source?.mode === "turso",
  })
  return { handle, opens: () => opens }
}

describe("createManagedHandle backoff", () => {
  it("retries a failed local open on the next call", async () => {
    const { handle, opens } = flakyHandle("local")

    await expect(handle.get()).rejects.toThrow("cold open failed")
    await expect(handle.get()).resolves.toEqual({ expiresAt: null })

    expect(opens()).toBe(2)
    await handle.close()
  })

  it("replays a failed Cloud open during the backoff window", async () => {
    const { handle, opens } = flakyHandle("turso")

    await expect(handle.get()).rejects.toThrow("cold open failed")
    await expect(handle.get()).rejects.toThrow("cold open failed")

    expect(opens()).toBe(1)
    await handle.close()
  })
})

import { describe, expect, it } from "vitest"
import { createShutdownCoordinator, type ShutdownSignalTarget } from "./shutdown"

const fakeProcess = () => {
  const listeners = new Map<NodeJS.Signals, Array<() => void>>()
  const kills: NodeJS.Signals[] = []
  const target: ShutdownSignalTarget = {
    on: (signal, listener) => {
      listeners.set(signal, [...(listeners.get(signal) ?? []), listener])
    },
    off: (signal, listener) => {
      listeners.set(
        signal,
        (listeners.get(signal) ?? []).filter((registered) => registered !== listener)
      )
    },
    listenerCount: (signal) => listeners.get(signal)?.length ?? 0,
    kill: (signal) => {
      kills.push(signal)
    },
  }
  const emit = (signal: NodeJS.Signals) => {
    for (const listener of listeners.get(signal) ?? []) listener()
  }
  return { target, emit, kills }
}

describe("createShutdownCoordinator", () => {
  it("runs each hook once and re-raises only the first signal when SIGINT follows SIGTERM", async () => {
    const fake = fakeProcess()
    const coordinator = createShutdownCoordinator({ target: fake.target })
    const calls: string[] = []
    coordinator.add(
      async () => {
        calls.push("auth")
      },
      () => {
        calls.push("app")
      }
    )

    fake.emit("SIGTERM")
    fake.emit("SIGINT")
    await coordinator.shutdown("SIGINT")

    expect(calls).toEqual(["auth", "app"])
    expect(fake.kills).toEqual(["SIGTERM"])
  })

  it("absorbs a repeated SIGTERM while hooks run and re-raises it once they settle", async () => {
    const fake = fakeProcess()
    const coordinator = createShutdownCoordinator({ target: fake.target })
    const calls: string[] = []
    const { promise: closed, resolve: finishClose } = Promise.withResolvers<void>()
    coordinator.add(async () => {
      calls.push("close")
      await closed
    })

    fake.emit("SIGTERM")
    fake.emit("SIGTERM")
    await Promise.resolve()

    expect(fake.kills).toEqual([])
    expect(fake.target.listenerCount("SIGTERM")).toBe(1)
    expect(fake.target.listenerCount("SIGINT")).toBe(1)

    finishClose()
    await coordinator.shutdown("SIGTERM")

    expect(calls).toEqual(["close"])
    expect(fake.target.listenerCount("SIGTERM")).toBe(0)
    expect(fake.target.listenerCount("SIGINT")).toBe(0)
    expect(fake.kills).toEqual(["SIGTERM"])
  })

  it("stops waiting on a hung hook after the timeout", async () => {
    const fake = fakeProcess()
    const coordinator = createShutdownCoordinator({ timeoutMs: 50, target: fake.target })
    const calls: string[] = []
    coordinator.add(
      () => new Promise<void>(() => undefined),
      () => {
        calls.push("app")
      }
    )

    const startedAt = performance.now()
    fake.emit("SIGTERM")
    await coordinator.shutdown("SIGTERM")

    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(calls).toEqual(["app"])
    expect(fake.kills).toEqual(["SIGTERM"])
  })
})

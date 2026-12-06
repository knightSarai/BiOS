import { TRPCClientError } from "@trpc/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type Connection = typeof import("./connection")

let browser: EventTarget & { addCount: number; removeCount: number }
let navigatorStub: { onLine: boolean }

const createWindow = () => {
  const target = new EventTarget()
  const stub = Object.assign(target, { addCount: 0, removeCount: 0 })
  const add = target.addEventListener.bind(target)
  const remove = target.removeEventListener.bind(target)
  stub.addEventListener = (...args: Parameters<EventTarget["addEventListener"]>) => {
    stub.addCount += 1
    add(...args)
  }
  stub.removeEventListener = (...args: Parameters<EventTarget["removeEventListener"]>) => {
    stub.removeCount += 1
    remove(...args)
  }
  return stub
}

const load = async (): Promise<Connection> => {
  vi.resetModules()
  return import("./connection")
}

const goOffline = () => {
  navigatorStub.onLine = false
  browser.dispatchEvent(new Event("offline"))
}

const goOnline = () => {
  navigatorStub.onLine = true
  browser.dispatchEvent(new Event("online"))
}

beforeEach(() => {
  browser = createWindow()
  navigatorStub = { onLine: true }
  vi.stubGlobal("window", browser)
  vi.stubGlobal("navigator", navigatorStub)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("isOffline", () => {
  it("is false on the server", async () => {
    vi.stubGlobal("window", undefined)
    navigatorStub.onLine = false
    const { isOffline, markOffline } = await load()
    markOffline()
    expect(isOffline()).toBe(false)
  })

  it("follows the browser's own connectivity", async () => {
    const { isOffline } = await load()
    expect(isOffline()).toBe(false)
    navigatorStub.onLine = false
    expect(isOffline()).toBe(true)
  })

  it("stays offline after an unreachable request until something gets through", async () => {
    const { isOffline, markOffline, markOnline } = await load()
    markOffline()
    expect(isOffline()).toBe(true)
    markOnline()
    expect(isOffline()).toBe(false)
  })
})

describe("subscribeConnection", () => {
  it("notifies on browser offline and online events", async () => {
    const { isOffline, subscribeConnection } = await load()
    const listener = vi.fn()
    const stop = subscribeConnection(listener)

    goOffline()
    expect(isOffline()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    goOnline()
    expect(isOffline()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it("notifies only on a transition, however often a state is marked", async () => {
    const { markOffline, markOnline, subscribeConnection } = await load()
    const listener = vi.fn()
    const stop = subscribeConnection(listener)

    markOffline()
    markOffline()
    expect(listener).toHaveBeenCalledTimes(1)
    markOnline()
    markOnline()
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it("clears an unreachable server when the browser comes back online", async () => {
    const { isOffline, markOffline, subscribeConnection } = await load()
    const stop = subscribeConnection(() => undefined)
    markOffline()
    goOnline()
    expect(isOffline()).toBe(false)
    stop()
  })

  it("attaches window listeners only while someone listens", async () => {
    const { onReconnect, subscribeConnection } = await load()
    expect(browser.addCount).toBe(0)

    const stopA = subscribeConnection(() => undefined)
    const stopB = onReconnect(() => undefined)
    expect(browser.addCount).toBe(2)

    stopA()
    expect(browser.removeCount).toBe(0)
    stopB()
    expect(browser.removeCount).toBe(2)

    const listener = vi.fn()
    const stopC = subscribeConnection(listener)
    expect(browser.addCount).toBe(4)
    stopC()
    goOffline()
    expect(listener).not.toHaveBeenCalled()
  })

  it("keeps two subscriptions of the same listener apart", async () => {
    const { markOffline, subscribeConnection } = await load()
    const listener = vi.fn()
    const stopA = subscribeConnection(listener)
    const stopB = subscribeConnection(listener)
    stopA()
    markOffline()
    expect(listener).toHaveBeenCalledTimes(1)
    stopB()
  })
})

describe("onReconnect", () => {
  it("fires when an unreachable server answers again", async () => {
    const { markOffline, markOnline, onReconnect } = await load()
    const listener = vi.fn()
    const stop = onReconnect(listener)

    markOnline()
    expect(listener).not.toHaveBeenCalled()
    markOffline()
    expect(listener).not.toHaveBeenCalled()
    markOnline()
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
  })

  it("fires on every browser online event", async () => {
    const { onReconnect } = await load()
    const listener = vi.fn()
    const stop = onReconnect(listener)

    goOnline()
    expect(listener).toHaveBeenCalledTimes(1)
    goOffline()
    goOnline()
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it("waits while the browser itself is still offline", async () => {
    const { markOffline, markOnline, onReconnect } = await load()
    const listener = vi.fn()
    const stop = onReconnect(listener)

    goOffline()
    markOffline()
    markOnline()
    expect(listener).not.toHaveBeenCalled()
    goOnline()
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
  })
})

describe("offlineActionProps", () => {
  it("disables an action and explains why while offline", async () => {
    const { OFFLINE_ACTION_MESSAGE, offlineActionProps } = await load()
    expect(offlineActionProps(true)).toEqual({
      disabled: true,
      title: OFFLINE_ACTION_MESSAGE,
    })
    expect(OFFLINE_ACTION_MESSAGE).toBe("Needs a connection")
  })

  it("leaves an action alone while online", async () => {
    const { offlineActionProps } = await load()
    expect(offlineActionProps(false)).toEqual({ disabled: false, title: undefined })
  })
})

describe("isNetworkError", () => {
  it("treats a failed fetch as a network error", async () => {
    const { isNetworkError } = await load()
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true)
  })

  it("treats a tRPC error wrapping a failed fetch as a network error", async () => {
    const { isNetworkError } = await load()
    const error = TRPCClientError.from(new TypeError("fetch failed"))
    expect(isNetworkError(error)).toBe(true)
  })

  it("treats any HTTP status as the server being reached", async () => {
    const { isNetworkError } = await load()
    for (const [code, httpStatus] of [
      ["BAD_REQUEST", 400],
      ["FORBIDDEN", 403],
      ["INTERNAL_SERVER_ERROR", 500],
    ] as const) {
      const error = TRPCClientError.from({
        error: { message: "No", code: -32600, data: { code, httpStatus } },
      })
      expect(isNetworkError(error)).toBe(false)
    }
  })

  it("treats an HTTP error as such even while the browser reports offline", async () => {
    const { isNetworkError } = await load()
    navigatorStub.onLine = false
    const error = TRPCClientError.from({
      error: { message: "No", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } },
    })
    expect(isNetworkError(error)).toBe(false)
  })

  it("treats any other failure as a network error only while the browser is offline", async () => {
    const { isNetworkError } = await load()
    const error = new Error("aborted")
    expect(isNetworkError(error)).toBe(false)
    navigatorStub.onLine = false
    expect(isNetworkError(error)).toBe(true)
  })
})

describe("onReturn", () => {
  const page = () => {
    const target = Object.assign(new EventTarget(), {
      visibilityState: "visible",
    })
    vi.stubGlobal("document", target)
    return {
      hide: () => {
        target.visibilityState = "hidden"
        target.dispatchEvent(new Event("visibilitychange"))
      },
      show: () => {
        target.visibilityState = "visible"
        target.dispatchEvent(new Event("visibilitychange"))
      },
    }
  }

  it("fires once when a hidden tab comes back, though focus comes back too", async () => {
    const tab = page()
    const { onReturn } = await load()
    const listener = vi.fn()
    onReturn(listener)

    tab.hide()
    browser.dispatchEvent(new Event("blur"))
    tab.show()
    browser.dispatchEvent(new Event("focus"))

    expect(listener).toHaveBeenCalledOnce()
  })

  it("fires when the window gets focus back, and not after it stops listening", async () => {
    page()
    const { onReturn } = await load()
    const listener = vi.fn()
    const stop = onReturn(listener)

    browser.dispatchEvent(new Event("focus"))
    expect(listener).not.toHaveBeenCalled()
    browser.dispatchEvent(new Event("blur"))
    browser.dispatchEvent(new Event("focus"))
    expect(listener).toHaveBeenCalledOnce()

    stop()
    browser.dispatchEvent(new Event("blur"))
    browser.dispatchEvent(new Event("focus"))
    expect(listener).toHaveBeenCalledOnce()
  })
})

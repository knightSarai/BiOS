import { useSyncExternalStore } from "react"

export const OFFLINE_ACTION_MESSAGE = "Needs a connection"

type Listener = () => void

const changeListeners = new Set<Listener>()
const reconnectListeners = new Set<Listener>()

// Set when a request never reached the server; the browser can still say it
// is online while the server is unreachable.
let unreachable = false
let lastOffline: boolean | undefined
let detachWindow: (() => void) | null = null

const browserOffline = () =>
  typeof navigator !== "undefined" && navigator.onLine === false

export const isOffline = () =>
  typeof window !== "undefined" && (unreachable || browserOffline())

const emit = (listeners: ReadonlySet<Listener>) => {
  for (const listener of [...listeners]) listener()
}

const settle = (before: boolean, reconnected = false) => {
  const offline = isOffline()
  lastOffline = offline
  if (before !== offline) emit(changeListeners)
  if (!offline && (reconnected || before)) emit(reconnectListeners)
}

export const markOffline = () => {
  const before = lastOffline ?? isOffline()
  unreachable = true
  settle(before)
}

export const markOnline = () => {
  const before = lastOffline ?? isOffline()
  unreachable = false
  settle(before)
}

const handleBrowserOnline = () => {
  const before = lastOffline ?? true
  unreachable = false
  settle(before, true)
}

const handleBrowserOffline = () => {
  settle(lastOffline ?? false)
}

const attachWindow = () => {
  if (detachWindow || typeof window === "undefined") return
  lastOffline = isOffline()
  window.addEventListener("online", handleBrowserOnline)
  window.addEventListener("offline", handleBrowserOffline)
  detachWindow = () => {
    window.removeEventListener("online", handleBrowserOnline)
    window.removeEventListener("offline", handleBrowserOffline)
  }
}

const releaseWindow = () => {
  if (changeListeners.size + reconnectListeners.size > 0) return
  detachWindow?.()
  detachWindow = null
}

const subscribeTo =
  (listeners: Set<Listener>) =>
  (listener: Listener): (() => void) => {
    const entry: Listener = () => listener()
    listeners.add(entry)
    attachWindow()
    return () => {
      listeners.delete(entry)
      releaseWindow()
    }
  }

export const subscribeConnection = subscribeTo(changeListeners)

export const onReconnect = subscribeTo(reconnectListeners)

export const useIsOffline = () =>
  useSyncExternalStore(subscribeConnection, isOffline, () => false)

export const offlineActionProps = (offline: boolean) => ({
  disabled: offline,
  title: offline ? OFFLINE_ACTION_MESSAGE : undefined,
})

const hasHttpStatus = (error: object) => {
  if (!("data" in error)) return false
  const data: unknown = error.data
  return (
    typeof data === "object" &&
    data !== null &&
    "httpStatus" in data &&
    typeof data.httpStatus === "number"
  )
}

const isClientErrorWrapper = (error: unknown): error is Error =>
  error instanceof Error && error.name === "TRPCClientError"

// fetch rejects with a TypeError when the request never got a response; any
// HTTP status, 4xx or 5xx, means the server was reached.
export const isNetworkError = (error: unknown): boolean => {
  if (error instanceof TypeError) return true
  if (isClientErrorWrapper(error)) {
    if (hasHttpStatus(error)) return false
    if (error.cause !== undefined && isNetworkError(error.cause)) return true
  }
  return browserOffline()
}

import { base64ToBytes, bytesToBase64 } from "@knight-os/data/content"
import { uuidV7 } from "@knight-os/data/domain"
import type { DataRouter } from "@knight-os/data/router"
import type { ContentOwner } from "@knight-os/data/schema"
import {
  docSchemaVersion,
  isNewerSchemaVersion,
  SCHEMA_VERSION,
  stampSchemaVersion,
  updateSchemaVersion,
} from "@knight-os/editor-core"
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server"
import * as Y from "yjs"
import {
  isNetworkError,
  isOffline,
  markOffline,
  markOnline,
  onReconnect,
} from "@/data/connection"
import { connectionTrackingFetch, dataClient } from "@/trpc/data-client"
import { getBaseUrl } from "@/trpc/transport"

type ContentInputs = inferRouterInputs<DataRouter>["content"]
type ContentOutputs = inferRouterOutputs<DataRouter>["content"]

export type LoadContentResult = ContentOutputs["load"]
export type DiffContentResult = ContentOutputs["diff"]
export type AppendContentResult = ContentOutputs["append"]
export type AppendContentInput = ContentInputs["append"]

export type ContentTransport = {
  load: (input: ContentInputs["load"]) => Promise<LoadContentResult>
  diff: (input: ContentInputs["diff"]) => Promise<DiffContentResult>
  append: (input: AppendContentInput) => Promise<AppendContentResult>
  appendKeepalive: (input: AppendContentInput) => Promise<AppendContentResult>
}

// Browsers refuse a keepalive request once the in-flight keepalive bodies pass 64 KiB.
export const KEEPALIVE_BODY_LIMIT = 60 * 1024

// Raw bytes per append; base64 grows it by a third, which keeps it well under the server's 5 MB cap.
export const MAX_BATCH_BYTES = 2 * 1024 * 1024

export const REMOTE_ORIGIN = Symbol("http-content-provider/remote")
export const STAMP_ORIGIN = Symbol("http-content-provider/stamp")

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const isAppendResult = (value: unknown): value is AppendContentResult =>
  isRecord(value) &&
  typeof value.head === "string" &&
  typeof value.previousHead === "string" &&
  typeof value.inserted === "boolean" &&
  typeof value.derivedChanged === "boolean" &&
  "derived" in value

const appendResultOf = (body: unknown) => {
  if (!isRecord(body) || !isRecord(body.result)) return null
  const data = body.result.data
  return isAppendResult(data) ? data : null
}

// A keepalive append the server answered with an error status, or with a body that isn't an
// append result (status is then null).
export class KeepaliveAppendError extends Error {
  readonly status: number | null

  constructor(status: number | null) {
    super(status === null ? "Unreadable append reply" : `Append failed with ${status}`)
    this.name = "KeepaliveAppendError"
    this.status = status
  }
}

const REJECTED_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 413, 422])
const REJECTED_CODES: ReadonlySet<string> = new Set([
  "BAD_REQUEST",
  "FORBIDDEN",
  "NOT_FOUND",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_CONTENT",
])

const trpcErrorData = (error: unknown) => {
  if (!(error instanceof Error) || error.name !== "TRPCClientError" || !("data" in error)) {
    return null
  }
  const data: unknown = error.data
  return isRecord(data) ? data : null
}

// The server looked at the request and will never accept it (403 means the member was removed);
// anything else (no connection, 5xx, 401, 408, 429, an unreadable reply) is worth sending again.
export const isRejectedRequest = (error: unknown) => {
  if (error instanceof KeepaliveAppendError) {
    return error.status !== null && REJECTED_STATUSES.has(error.status)
  }
  const data = trpcErrorData(error)
  if (!data) return false
  if (typeof data.httpStatus === "number" && REJECTED_STATUSES.has(data.httpStatus)) return true
  return typeof data.code === "string" && REJECTED_CODES.has(data.code)
}

export const createDataClientTransport = (
  client = dataClient,
  baseUrl = getBaseUrl(),
  fetchImpl: typeof fetch = connectionTrackingFetch
): ContentTransport => ({
  load: (input) => client.content.load.query(input),
  diff: (input) => client.content.diff.mutate(input),
  append: (input) => client.content.append.mutate(input),
  // A plain, unbatched tRPC POST: the body is the raw input and the reply is
  // `{ result: { data } }`, so it can ride a keepalive request past page unload.
  appendKeepalive: async (input) => {
    const body = JSON.stringify(input)
    const response = await fetchImpl(`${baseUrl}/api/data/content.append`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body,
      keepalive: new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_LIMIT,
    })
    if (!response.ok) throw new KeepaliveAppendError(response.status)
    const result = appendResultOf(await response.json().catch(() => null))
    if (!result) throw new KeepaliveAppendError(null)
    return result
  },
})

type Batch = { id: string; update: Uint8Array }

type Timer = ReturnType<typeof setTimeout>

const PARKED_RETRY_MS = 5000

// Edits still unsent when their provider is destroyed (an in-app navigation, or one while
// offline) outlive it here, oldest first per owner. Each batch builds on the ones before it, so
// an owner has at most one request out and nothing is sent past a batch the server refused.
type ParkedBatch = {
  transport: ContentTransport
  input: AppendContentInput
  onError?: (message: string) => void
}

const parked = new Map<string, ParkedBatch[]>()
// Owners with a request out, and whether it rides keepalive, which survives a page unload.
const parkedSending = new Map<string, "keepalive" | "append">()
// Batches waiting on a keepalive a destroyed provider left out, before they join their owner's
// queue; held so an unload still warns about them.
const behindKeepalive = new Set<ParkedBatch[]>()
let parkedTimer: Timer | null = null
let stopParkedReconnect: (() => void) | null = null

const ownerKey = (workspace: string, owner: ContentOwner) =>
  `${workspace}:${owner.kind}:${owner.id}`

const isWaiting = (key: string, queue: ParkedBatch[]) =>
  queue.length > (parkedSending.get(key) === "keepalive" ? 1 : 0)

export const hasParkedContent = () =>
  behindKeepalive.size > 0 || [...parked].some(([key, queue]) => isWaiting(key, queue))

const blockUnloadWhileParked = (event: BeforeUnloadEvent) => {
  if (!hasParkedContent()) return
  event.preventDefault()
  event.returnValue = ""
}

const holdUnload = () => {
  if (typeof window === "undefined") return
  window.addEventListener("beforeunload", blockUnloadWhileParked)
}

const releaseParked = () => {
  if (parked.size > 0 || behindKeepalive.size > 0) return
  if (parkedTimer !== null) clearTimeout(parkedTimer)
  parkedTimer = null
  stopParkedReconnect?.()
  stopParkedReconnect = null
  if (typeof window !== "undefined") {
    window.removeEventListener("beforeunload", blockUnloadWhileParked)
  }
}

const scheduleParkedRetry = () => {
  stopParkedReconnect ??= onReconnect(retryParked)
  parkedTimer ??= setTimeout(retryParked, PARKED_RETRY_MS)
}

const parkQueue = (key: string, batches: ParkedBatch[]) => {
  if (batches.length === 0) return
  holdUnload()
  parked.set(key, [...(parked.get(key) ?? []), ...batches])
}

const settleParked = (
  key: string,
  batch: ParkedBatch,
  via: "keepalive" | "append",
  sent: Promise<AppendContentResult>
) => {
  parkedSending.set(key, via)
  sent.then(
    () => {
      parkedSending.delete(key)
      const rest = (parked.get(key) ?? []).filter((each) => each !== batch)
      if (rest.length > 0) parked.set(key, rest)
      else parked.delete(key)
      releaseParked()
      sendParked(key, via)
    },
    (error: unknown) => {
      parkedSending.delete(key)
      if (isNetworkError(error)) markOffline()
      if (!isRejectedRequest(error)) {
        scheduleParkedRetry()
        return
      }
      parked.delete(key)
      batch.onError?.(SAVE_ERROR_MESSAGE)
      releaseParked()
    }
  )
}

const sendParked = (key: string, via: "keepalive" | "append") => {
  const batch = parked.get(key)?.[0]
  if (!batch || parkedSending.has(key)) return
  const sent =
    via === "keepalive"
      ? batch.transport.appendKeepalive(batch.input)
      : batch.transport.append(batch.input)
  settleParked(key, batch, via, sent)
}

const retryParked = () => {
  if (parkedTimer !== null) clearTimeout(parkedTimer)
  parkedTimer = null
  for (const key of parked.keys()) sendParked(key, "append")
}

// Sent with keepalive so it survives a page unload as well as an in-app navigation; batches
// already held for the same owner go first.
const handOff = (key: string, batches: ParkedBatch[]) => {
  if (batches.length === 0) return
  parkQueue(key, batches)
  sendParked(key, "keepalive")
}

// A keepalive already out for the first batch is waited on rather than sent again; the rest go
// behind it. With batches already held for the owner, the rest join their queue once it lands,
// and all of them do if it has to be sent again.
const handOffBehind = (
  key: string,
  batches: ParkedBatch[],
  sent: Promise<AppendContentResult>
) => {
  const [first, ...rest] = batches
  if (!first) return
  if (!parked.has(key) && !parkedSending.has(key)) {
    parkQueue(key, batches)
    settleParked(key, first, "keepalive", sent)
    return
  }
  if (rest.length > 0) {
    behindKeepalive.add(rest)
    holdUnload()
  }
  sent.then(
    () => {
      behindKeepalive.delete(rest)
      parkQueue(key, rest)
      sendParked(key, "keepalive")
      releaseParked()
    },
    (error: unknown) => {
      behindKeepalive.delete(rest)
      if (isRejectedRequest(error)) {
        first.onError?.(SAVE_ERROR_MESSAGE)
        releaseParked()
        return
      }
      if (isNetworkError(error)) markOffline()
      parkQueue(key, batches)
      scheduleParkedRetry()
    }
  )
}

const park = (key: string, batches: ParkedBatch[]) => {
  parkQueue(key, batches)
  if (parked.has(key)) scheduleParkedRetry()
}

export type HttpContentProviderOptions = {
  ydoc: Y.Doc
  workspace: string
  owner: ContentOwner
  transport?: ContentTransport
  debounceMs?: number
  maxWaitMs?: number
  pollIntervalMs?: number
  retryDelayMs?: number
  maxRetryDelayMs?: number
  maxBatchBytes?: number
  onError?: (message: string) => void
  onDerivedChange?: (change: { derived: AppendContentResult["derived"] | null }) => void
  onNewerVersion?: () => void
  onSyncStateChange?: (state: { unsaved: boolean }) => void
  // The schema this client understands; tests set it to play an older client.
  supportedSchemaVersion?: number
}

export const LOAD_ERROR_MESSAGE = "This document couldn't be opened."
export const SAVE_ERROR_MESSAGE = "Changes couldn't be saved."
export const PULL_ERROR_MESSAGE = "Changes from other devices couldn't be loaded."

export const createHttpContentProvider = ({
  ydoc,
  workspace,
  owner,
  transport = createDataClientTransport(),
  debounceMs = 250,
  maxWaitMs = 1000,
  pollIntervalMs = 5000,
  retryDelayMs = 2000,
  maxRetryDelayMs = 30_000,
  maxBatchBytes = MAX_BATCH_BYTES,
  onError,
  onDerivedChange,
  onNewerVersion,
  onSyncStateChange,
  supportedSchemaVersion = SCHEMA_VERSION,
}: HttpContentProviderOptions) => {
  let head: string | undefined
  let loaded = false
  let destroyed = false
  let newerVersion = false
  let stampChecked = false
  let pending: Uint8Array[] = []
  // Batches the server hasn't confirmed, oldest first. A batch keeps its id
  // across retries so a resend the server already stored is a no-op.
  let outbox: Batch[] = []
  let waitingForReconnect = false
  // The server refused outbox[0] for good. Later batches build on it, so nothing is sent past it
  // until the outbox empties.
  let sendHalted = false
  let failures = 0
  let reportedFailureId: string | null = null
  let pullErrorReported = false
  let wakeLoad: (() => void) | null = null
  let loadRetryTimer: Timer | null = null
  let lastUnsaved = false
  let draining: Promise<void> | null = null
  // The keepalive request out, if any; one at a time, so a later batch never overtakes it.
  let keepalive: { batchId: string; sent: Promise<AppendContentResult> } | null = null
  let pulling: Promise<void> | null = null
  let debounceTimer: Timer | null = null
  let maxWaitTimer: Timer | null = null
  let retryTimer: Timer | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  const hasUnsavedChanges = () => outbox.length > 0 || pending.length > 0

  const notifySync = () => {
    const unsaved = hasUnsavedChanges()
    if (unsaved === lastUnsaved) return
    lastUnsaved = unsaved
    onSyncStateChange?.({ unsaved })
  }

  const clearBatchTimers = () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    if (maxWaitTimer !== null) clearTimeout(maxWaitTimer)
    debounceTimer = null
    maxWaitTimer = null
  }

  const clearRetryTimer = () => {
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
  }

  const pushBatch = (updates: Uint8Array[]) => {
    const update = updates.length === 1 ? updates[0] : Y.mergeUpdatesV2(updates)
    outbox.push({ id: uuidV7(), update })
  }

  // Split in order, so each batch only builds on the ones before it; a single update over the
  // budget still goes out alone.
  const takePending = () => {
    let group: Uint8Array[] = []
    let groupBytes = 0
    for (const update of pending) {
      if (group.length > 0 && groupBytes + update.byteLength > maxBatchBytes) {
        pushBatch(group)
        group = []
        groupBytes = 0
      }
      group.push(update)
      groupBytes += update.byteLength
    }
    if (group.length > 0) pushBatch(group)
    pending = []
  }

  const removeFromOutbox = (id: string) => {
    outbox = outbox.filter((batch) => batch.id !== id)
    if (outbox.length === 0) sendHalted = false
  }

  const appendInput = (batch: Batch): AppendContentInput => ({
    workspace,
    id: batch.id,
    owner,
    update: bytesToBase64(batch.update),
  })

  // Edits already queued were made against a body this version understands, so they still go
  // out; nothing made after this point is sent.
  const enterNewerVersion = () => {
    if (newerVersion) return
    newerVersion = true
    onNewerVersion?.()
  }

  const checkVersion = () => {
    if (isNewerSchemaVersion(ydoc, supportedSchemaVersion)) enterNewerVersion()
  }

  // Flagged before the update lands, so an editor bound to the doc can let go of it first and
  // never rewrites blocks it doesn't know.
  const applyRemote = (encoded: string) => {
    const bytes = base64ToBytes(encoded)
    if (bytes.length === 0) {
      checkVersion()
      return
    }
    if (!newerVersion && updateSchemaVersion(bytes) > supportedSchemaVersion) {
      enterNewerVersion()
    }
    Y.applyUpdateV2(ydoc, bytes, REMOTE_ORIGIN)
    checkVersion()
  }

  // Our own append moves the server's head; anyone else's in between means there are edits we
  // haven't pulled yet, so the head stays put and the next pull fetches them.
  const adoptHead = (result: AppendContentResult) => {
    if (result.inserted && head !== undefined && result.previousHead === head) {
      head = result.head
    }
  }

  // Written on a scratch doc with a client id of its own, so the stamp starts at clock 0 and
  // applies on its own: stamped on this doc it would follow the edit that caused it, and a
  // receiver holding only the first batch couldn't apply it until that edit arrived.
  const stampOnFirstEdit = () => {
    if (stampChecked || !loaded) return
    stampChecked = true
    if (docSchemaVersion(ydoc) >= supportedSchemaVersion) return
    const stampDoc = new Y.Doc()
    stampSchemaVersion(stampDoc, supportedSchemaVersion)
    const stampBytes = Y.encodeStateAsUpdateV2(stampDoc)
    stampDoc.destroy()
    Y.applyUpdateV2(ydoc, stampBytes, STAMP_ORIGIN)
  }

  const scheduleRetry = () => {
    if (destroyed || retryTimer !== null) return
    const delay = Math.min(retryDelayMs * 2 ** failures, maxRetryDelayMs)
    failures += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      void resume()
    }, delay)
  }

  const handleSendError = (error: unknown, batch: Batch) => {
    if (isNetworkError(error)) {
      markOffline()
      waitingForReconnect = true
      scheduleRetry()
      return
    }
    if (isRejectedRequest(error)) sendHalted = true
    else scheduleRetry()
    if (reportedFailureId === batch.id) return
    reportedFailureId = batch.id
    onError?.(SAVE_ERROR_MESSAGE)
  }

  const sendNext = async () => {
    takePending()
    const batch = outbox[0]
    if (!batch) return false
    let result: AppendContentResult
    try {
      result = await transport.append(appendInput(batch))
    } catch (error) {
      if (!destroyed) handleSendError(error, batch)
      return false
    }
    if (destroyed) return false
    removeFromOutbox(batch.id)
    adoptHead(result)
    failures = 0
    notifySync()
    markOnline()
    if (result.derivedChanged) onDerivedChange?.({ derived: result.derived })
    return true
  }

  const drain = () => {
    if (draining) return draining
    draining = (async () => {
      while (
        !destroyed &&
        loaded &&
        !waitingForReconnect &&
        !sendHalted &&
        hasUnsavedChanges()
      ) {
        clearBatchTimers()
        // The batch a keepalive carries is never sent twice at once; a failed one schedules
        // its own retry.
        if (keepalive !== null) {
          if (!(await keepalive.sent.then(() => true, () => false))) break
          continue
        }
        if (!(await sendNext())) break
      }
    })().finally(() => {
      draining = null
    })
    return draining
  }

  const flush = () => {
    clearBatchTimers()
    return drain()
  }

  const scheduleFlush = () => {
    if (!loaded || destroyed) return
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => void flush(), debounceMs)
    maxWaitTimer ??= setTimeout(() => void flush(), maxWaitMs)
  }

  const pullNow = () => {
    if (!loaded || destroyed) return Promise.resolve()
    if (pulling) return pulling
    pulling = (async () => {
      try {
        const result = await transport.diff({
          workspace,
          owner,
          stateVector: bytesToBase64(Y.encodeStateVector(ydoc)),
          head,
        })
        if (destroyed) return
        markOnline()
        pullErrorReported = false
        if (!result.unchanged) {
          applyRemote(result.update)
          head = result.head
          onDerivedChange?.({ derived: null })
        } else {
          head = result.head
        }
      } catch (error) {
        if (destroyed) return
        if (isNetworkError(error)) {
          markOffline()
          scheduleRetry()
          return
        }
        if (pullErrorReported) return
        pullErrorReported = true
        onError?.(PULL_ERROR_MESSAGE)
      }
    })().finally(() => {
      pulling = null
    })
    return pulling
  }

  const resume = async () => {
    if (destroyed) return
    clearRetryTimer()
    waitingForReconnect = false
    await drain()
    await pullNow()
  }

  // One batch at a time, oldest first: a later batch builds on the one before, so it never goes
  // out behind one that failed.
  const sendKeepaliveNext = () => {
    const batch = outbox[0]
    if (destroyed || sendHalted || keepalive !== null || !batch) return
    const sent = transport.appendKeepalive(appendInput(batch))
    keepalive = { batchId: batch.id, sent }
    sent.then(
      (result) => {
        keepalive = null
        removeFromOutbox(batch.id)
        if (!destroyed) {
          adoptHead(result)
          if (result.derivedChanged) onDerivedChange?.({ derived: result.derived })
        }
        notifySync()
        sendKeepaliveNext()
      },
      (error: unknown) => {
        keepalive = null
        if (!destroyed) handleSendError(error, batch)
      }
    )
  }

  // A hidden page keeps running, so a foreground send already out carries on and takes the rest
  // with it; an unloading page can cut it off, so the batch also goes out on keepalive.
  const sendKeepalive = (unloading: boolean) => {
    if (!loaded || destroyed) return
    clearBatchTimers()
    takePending()
    notifySync()
    if (!unloading && draining !== null) return
    sendKeepaliveNext()
  }

  const handleUpdate = (update: Uint8Array, origin: unknown) => {
    if (
      destroyed ||
      newerVersion ||
      origin === REMOTE_ORIGIN ||
      isNewerSchemaVersion(ydoc, SCHEMA_VERSION)
    ) {
      return
    }
    // The stamp goes ahead of every unsent edit, so the first batch out carries it even when the
    // edit that caused it is too big to share a batch.
    if (origin === STAMP_ORIGIN) pending.unshift(update)
    else {
      stampOnFirstEdit()
      pending.push(update)
    }
    notifySync()
    scheduleFlush()
  }

  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasUnsavedChanges()) return
    event.preventDefault()
    event.returnValue = ""
  }

  const handleVisibility = () => {
    if (document.visibilityState === "hidden") sendKeepalive(false)
    else void resume()
  }

  const handleFocus = () => void resume()

  const handlePageHide = () => sendKeepalive(true)

  const pageHidden = () =>
    typeof document !== "undefined" && document.visibilityState === "hidden"

  const startPolling = () => {
    pollTimer = setInterval(() => {
      if (!isOffline() && !pageHidden()) void pullNow()
    }, pollIntervalMs)
  }

  ydoc.on("updateV2", handleUpdate)
  const stopReconnect = onReconnect(() => {
    if (loaded) void resume()
    else wakeLoad?.()
  })
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleBeforeUnload)
    window.addEventListener("pagehide", handlePageHide)
    window.addEventListener("focus", handleFocus)
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibility)
  }

  const waitToRetryLoad = (attempt: number) =>
    new Promise<void>((resolve) => {
      wakeLoad = () => {
        if (loadRetryTimer !== null) clearTimeout(loadRetryTimer)
        loadRetryTimer = null
        wakeLoad = null
        resolve()
      }
      loadRetryTimer = setTimeout(wakeLoad, Math.min(retryDelayMs * 2 ** attempt, maxRetryDelayMs))
    })

  // Keeps trying until the content arrives, the server rejects the request, or the provider is
  // destroyed; the failure is reported once.
  const loadContent = async () => {
    for (let attempt = 0; !destroyed; attempt += 1) {
      try {
        return await transport.load({ workspace, owner })
      } catch (error) {
        if (destroyed) return null
        if (isNetworkError(error)) markOffline()
        if (attempt === 0) onError?.(LOAD_ERROR_MESSAGE)
        if (isRejectedRequest(error)) throw error
        await waitToRetryLoad(attempt)
      }
    }
    return null
  }

  const whenLoaded = (async () => {
    const result: LoadContentResult | null = await loadContent()
    if (destroyed || result === null) return
    markOnline()
    if (!result.unchanged) applyRemote(result.update)
    else checkVersion()
    head = result.head
    loaded = true
    startPolling()
    if (pending.length > 0) {
      stampOnFirstEdit()
      scheduleFlush()
    }
  })()
  // Callers await whenLoaded; this keeps an unawaited failure from surfacing as unhandled.
  whenLoaded.catch(() => undefined)

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    takePending()
    if (sendHalted) {
      if (reportedFailureId !== outbox[0]?.id) onError?.(SAVE_ERROR_MESSAGE)
    } else {
      const remaining = outbox.map((batch) => ({ transport, input: appendInput(batch), onError }))
      const key = ownerKey(workspace, owner)
      if (keepalive !== null && keepalive.batchId === outbox[0]?.id) {
        handOffBehind(key, remaining, keepalive.sent)
      } else if (waitingForReconnect) park(key, remaining)
      else handOff(key, remaining)
    }
    outbox = []
    clearBatchTimers()
    clearRetryTimer()
    wakeLoad?.()
    if (pollTimer !== null) clearInterval(pollTimer)
    pollTimer = null
    ydoc.off("updateV2", handleUpdate)
    stopReconnect()
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", handleBeforeUnload)
      window.removeEventListener("pagehide", handlePageHide)
      window.removeEventListener("focus", handleFocus)
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibility)
    }
  }

  return {
    whenLoaded,
    flush,
    pullNow,
    destroy,
    hasUnsavedChanges,
    isNewerVersion: () => newerVersion,
    isLoaded: () => loaded,
    head: () => head,
  }
}

export type HttpContentProvider = ReturnType<typeof createHttpContentProvider>

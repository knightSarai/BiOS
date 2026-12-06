import {
  now,
  parseUtc,
  secondsBetween,
  utcPlusSeconds,
  type UtcDatetime,
} from "@knight-os/core/datetime"
import { tokenExpiresSoon, tokenStillValid } from "./turso-app-db"

export type ManagedOpened = { expiresAt: UtcDatetime | null }

export type ManagedHandleOptions<TSource, TOpened extends ManagedOpened> = {
  resolveSource: () => TSource
  open: (source: TSource, options: { runMigrations: boolean }) => Promise<TOpened>
  close: (opened: TOpened) => void | Promise<void>
  refreshBackoffSeconds?: number
  beforeGet?: (source: TSource | null) => void
  onRefreshError?: (error: unknown) => void
  shouldBackoff?: (source: TSource | null) => boolean
}

// A refresh starts an hour before the old token expires, so closing the old connection
// after half that leaves in-flight requests on a still-valid token.
export const RETIRED_CLOSE_DELAY_MS = 30 * 60_000

export const DEFAULT_REFRESH_BACKOFF_SECONDS = 60

export class ManagedHandleClosedError extends Error {
  constructor() {
    super("Database handle was closed while opening")
    this.name = "ManagedHandleClosedError"
  }
}

// Opens lazily, migrates once, and swaps to a fresh token in the background while the current
// one is still valid, so queries only wait on a cold start or an already-expired token.
export const createManagedHandle = <TSource, TOpened extends ManagedOpened>({
  resolveSource,
  open,
  close: closeOpened,
  refreshBackoffSeconds = DEFAULT_REFRESH_BACKOFF_SECONDS,
  beforeGet,
  onRefreshError,
  shouldBackoff = () => true,
}: ManagedHandleOptions<TSource, TOpened>) => {
  let source: TSource | null = null
  let current: TOpened | null = null
  let opening: Promise<TOpened> | null = null
  let migrated = false
  let generation = 0
  let backoffUntil: UtcDatetime | null = null
  let lastError: { error: unknown } | null = null
  const retired = new Map<TOpened, ReturnType<typeof setTimeout>>()
  const pendingOpens = new Set<Promise<void>>()

  const closeQuietly = async (opened: TOpened) => {
    try {
      await closeOpened(opened)
    } catch {
      return
    }
  }

  const retire = (stale: TOpened) => {
    const timer = setTimeout(() => {
      retired.delete(stale)
      void closeQuietly(stale)
    }, RETIRED_CLOSE_DELAY_MS)
    timer.unref()
    retired.set(stale, timer)
  }

  const inBackoff = () =>
    backoffUntil !== null && secondsBetween(parseUtc(now()), backoffUntil) > 0

  const startOpen = (): Promise<TOpened> => {
    const openGeneration = generation
    let superseded: TOpened | null = null
    const attempt = (async () => {
      source ??= resolveSource()
      return open(source, { runMigrations: !migrated })
    })()
    const settled = attempt.then(
      (next) => {
        if (openGeneration !== generation) {
          superseded = next
          throw new ManagedHandleClosedError()
        }
        migrated = true
        backoffUntil = null
        lastError = null
        const stale = current
        current = next
        if (stale) retire(stale)
        return next
      },
      (error: unknown) => {
        if (openGeneration === generation && shouldBackoff(source)) {
          backoffUntil = utcPlusSeconds(refreshBackoffSeconds)
          lastError = { error }
        }
        throw error
      }
    )
    // `close()` waits on this, so a superseded open has closed its connection before it resolves.
    const cleanedUp = settled.then(
      () => undefined,
      async () => {
        if (superseded) await closeQuietly(superseded)
      }
    )
    pendingOpens.add(cleanedUp)
    void cleanedUp.finally(() => pendingOpens.delete(cleanedUp))
    opening = settled
    settled
      .finally(() => {
        if (opening === settled) opening = null
      })
      .catch(() => undefined)
    return settled
  }

  // With no usable connection, a failure inside the backoff window is replayed instead of
  // calling the Platform API again on every query during an outage.
  const get = async (): Promise<TOpened> => {
    beforeGet?.(source)
    if (current) {
      const { expiresAt } = current
      if (expiresAt === null || !tokenExpiresSoon(expiresAt)) return current
      if (tokenStillValid(expiresAt)) {
        if (!opening && !inBackoff()) {
          startOpen().catch((error: unknown) => {
            if (!(error instanceof ManagedHandleClosedError)) onRefreshError?.(error)
          })
        }
        return current
      }
    }
    if (opening) return opening
    if (lastError && inBackoff()) throw lastError.error
    return startOpen()
  }

  const close = async () => {
    generation += 1
    opening = null
    backoffUntil = null
    lastError = null
    const closing = [...retired].map(([stale, timer]) => {
      clearTimeout(timer)
      return closeQuietly(stale)
    })
    retired.clear()
    if (current) closing.push(closeQuietly(current))
    const inFlight = [...pendingOpens]
    current = null
    source = null
    migrated = false
    await Promise.allSettled([...closing, ...inFlight])
  }

  return { get, close }
}

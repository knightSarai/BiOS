import { addSeconds, now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import type { AppRouter } from "@knight-os/server/trpc"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import type { TRPCClient } from "@trpc/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/trpc/client", () => ({ trpcClient: {} }))

const FILES_BASE_URL = "https://uploads.bios.test"

type Minted = { token: string; filesBaseUrl: string; expiresAt: UtcDatetime }

const mint = vi.fn<(input: unknown, options: { signal?: AbortSignal }) => Promise<Minted>>()
const fetchMock = vi.fn<typeof fetch>()
const client = { files: { mintMediaToken: { mutate: mint } } } as unknown as TRPCClient<AppRouter>

const minted = (token: string): Minted => ({
  token,
  filesBaseUrl: FILES_BASE_URL,
  expiresAt: addSeconds(parseUtc(now()), 1800),
})

const deferred = () => Promise.withResolvers<Minted>()

// The sign-out flag lives for the page, so each test gets a fresh copy of the module.
const load = async () => {
  vi.resetModules()
  return import("./media-session")
}

const watch = async (queryClient: QueryClient) => {
  const { mediaSessionQueryOptions } = await import("./media-session")
  const observer = new QueryObserver(queryClient, mediaSessionQueryOptions(client))
  const stop = observer.subscribe(() => {})
  return { observer, stop }
}

beforeEach(() => {
  mint.mockReset().mockImplementation(() => Promise.resolve(minted("t1")))
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })))
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("media session", () => {
  it("mints one session token for every workspace", async () => {
    await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)

    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))

    const [input, options] = mint.mock.calls[0]
    expect(input).toBeUndefined()
    expect(options.signal).toBeInstanceOf(AbortSignal)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${FILES_BASE_URL}/auth/cookie`)
    expect(init?.method).toBe("POST")
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    stop()
  })

  it("lets images that fail together share one refresh", async () => {
    const { refreshMediaSession } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))
    const pending = deferred()
    mint.mockImplementationOnce(() => pending.promise)

    const refreshes = [1, 2, 3].map(() => refreshMediaSession(queryClient))
    pending.resolve(minted("t2"))
    await Promise.all(refreshes)

    expect(mint).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ token: "t2" }))
    stop()
  })

  it("aborts a mint in flight at sign-out and never mints again", async () => {
    const { clearMediaSession, refreshMediaSession } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))
    const pending = deferred()
    mint.mockImplementationOnce(() => pending.promise)
    void refreshMediaSession(queryClient).catch(() => undefined)
    await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2))
    const signal = mint.mock.calls[1]?.[1].signal

    await clearMediaSession(queryClient)

    expect(signal?.aborted).toBe(true)
    const [deleteUrl, deleteInit] = fetchMock.mock.calls.at(-1) ?? []
    expect(deleteUrl).toBe(`${FILES_BASE_URL}/auth/cookie`)
    expect(deleteInit).toMatchObject({ method: "DELETE", credentials: "include" })
    expect(deleteInit?.signal).toBeInstanceOf(AbortSignal)
    await queryClient.invalidateQueries()
    await refreshMediaSession(queryClient)
    expect(mint).toHaveBeenCalledTimes(2)
    stop()
  })

  it("lets an interval tick armed before sign-out neither mint nor set the cookie", async () => {
    const { clearMediaSession, mediaSessionQueryOptions } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))
    const before = observer.getCurrentResult().data

    await clearMediaSession(queryClient)
    const calls = { mint: mint.mock.calls.length, fetch: fetchMock.mock.calls.length }
    // fetchQuery ignores enabled, the way an interval already armed by the observer does.
    const ticked = await queryClient.fetchQuery({
      ...mediaSessionQueryOptions(client),
      staleTime: 0,
    })

    expect(ticked).toEqual(before)
    expect(mint).toHaveBeenCalledTimes(calls.mint)
    expect(fetchMock).toHaveBeenCalledTimes(calls.fetch)
    expect(observer.getCurrentResult()).toMatchObject({ status: "success", failureCount: 0 })
    stop()
  })

  it("never sets the cookie from a mint that lands after sign-out began", async () => {
    const { clearMediaSession, refreshMediaSession } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))
    const pending = deferred()
    mint.mockImplementationOnce(() => pending.promise)
    void refreshMediaSession(queryClient).catch(() => undefined)
    await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2))

    await clearMediaSession(queryClient)
    pending.resolve(minted("t2"))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")
    expect(posts.map(([, init]) => init?.body)).toEqual([JSON.stringify({ token: "t1" })])
    stop()
  })

  it("refuses without retrying when sign-out began before any session was cached", async () => {
    const { clearMediaSession, mediaSessionQueryOptions, MediaSessionSignedOutError } =
      await load()
    const queryClient = new QueryClient()
    await clearMediaSession(queryClient)

    await expect(
      queryClient.fetchQuery(mediaSessionQueryOptions(client))
    ).rejects.toBeInstanceOf(MediaSessionSignedOutError)
    expect(mint).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(queryClient.getQueryState(mediaSessionQueryOptions(client).queryKey)).toMatchObject({
      status: "error",
      fetchStatus: "idle",
    })
  })

  it("mints again for a mounted observer after a sign-out that failed", async () => {
    const { clearMediaSession, resumeMediaSession } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))

    await clearMediaSession(queryClient)
    mint.mockImplementationOnce(() => Promise.resolve(minted("t2")))
    await resumeMediaSession(queryClient)

    await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2))
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify({ token: "t2" }))
    )
    expect(observer.getCurrentResult().status).toBe("success")
    stop()
  })

  it("gives up on a stalled files host after a bounded wait", async () => {
    const { clearMediaSession, CLEAR_COOKIE_TIMEOUT_MS } = await load()
    const queryClient = new QueryClient()
    const { observer, stop } = await watch(queryClient)
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("success"))
    const timeout = new AbortController()
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal)
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        })
    )

    let settled = false
    const clearing = clearMediaSession(queryClient).then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    expect(settled).toBe(false)

    timeout.abort(new DOMException("timed out", "TimeoutError"))
    await clearing
    expect(timeoutSpy).toHaveBeenCalledWith(CLEAR_COOKIE_TIMEOUT_MS)
    expect(CLEAR_COOKIE_TIMEOUT_MS).toBeLessThanOrEqual(2000)
    stop()
  })
})

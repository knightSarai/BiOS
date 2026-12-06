import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { logger } from "@knight-os/server/files-server"
import { createFilesFetchHandler, type FilesHandlerDeps } from "./handler"

const firstHeader = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim()

export const toWebRequest = (incoming: IncomingMessage, signal: AbortSignal) => {
  const forwardedProto = firstHeader(incoming.headers["x-forwarded-proto"])
  const protocol = forwardedProto === "https" ? "https" : "http"
  const host = firstHeader(incoming.headers.host) ?? "localhost"
  const url = new URL(incoming.url ?? "/", `${protocol}://${host}`)

  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
  }

  const method = (incoming.method ?? "GET").toUpperCase()
  const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
  return new Request(url, {
    method,
    headers,
    signal,
    ...(hasBody && {
      body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
      duplex: "half" as const,
    }),
  })
}

const writeWebResponse = async (response: Response, outgoing: ServerResponse) => {
  const headers: Record<string, string | string[]> = {}
  response.headers.forEach((value, name) => {
    headers[name] = value
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length > 0) headers["set-cookie"] = cookies
  outgoing.writeHead(response.status, headers)

  if (response.body === null) {
    outgoing.end()
    return
  }

  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  outgoing.on("close", cancel)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!outgoing.write(value)) {
        await new Promise<void>((resolve) => {
          outgoing.once("drain", resolve)
          outgoing.once("close", resolve)
        })
      }
      if (outgoing.destroyed) break
    }
    outgoing.end()
  } catch (error) {
    outgoing.destroy(error instanceof Error ? error : new Error(String(error)))
  } finally {
    outgoing.off("close", cancel)
  }
}

export const createNodeFilesServer = (deps: FilesHandlerDeps = {}) => {
  const handle = createFilesFetchHandler(deps)

  return createServer((incoming, outgoing) => {
    const abort = new AbortController()
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) abort.abort()
    })

    void (async () => {
      let response: Response
      try {
        response = await handle(toWebRequest(incoming, abort.signal))
      } catch (error) {
        logger.error({ err: error, url: incoming.url }, "Files request failed")
        response = new Response(null, { status: 500, headers: { "Cache-Control": "no-store" } })
      }
      await writeWebResponse(response, outgoing)
    })()
  })
}

import { createServerFn } from "@tanstack/react-start"
import { getRequestHeaders } from "@tanstack/react-start/server"

export function getBaseUrl() {
  if (typeof window !== "undefined") return ""
  const port = process.env.PORT ?? process.env.VITE_DEV_SERVER_PORT ?? "3000"
  return `http://localhost:${port}`
}

const getHeaders = createServerFn({ method: "GET" }).handler(async () =>
  Object.fromEntries(getRequestHeaders())
)

export async function forwardRequestHeaders() {
  if (typeof window !== "undefined") return {}
  return await getHeaders()
}

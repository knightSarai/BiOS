import { createFileRoute } from "@tanstack/react-router"
import {
  handleMediaCookieExchange,
  handleMediaCookieOptions,
} from "@/files/server-handlers"

export const Route = createFileRoute("/auth/cookie")({
  server: {
    handlers: {
      OPTIONS: ({ request }) => handleMediaCookieOptions(request),
      POST: ({ request }) => handleMediaCookieExchange(request),
    },
  },
})

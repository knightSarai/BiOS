import { createFileRoute } from "@tanstack/react-router"
import { handleFileGcPost } from "@/files/server-handlers"
import { userSessionMiddleware } from "../../../middlewares"

export const Route = createFileRoute("/api/files/gc")({
  server: {
    middleware: [userSessionMiddleware],
    handlers: {
      POST: ({ request, context }) =>
        handleFileGcPost(request, {
          sessionUserRole: context.user?.role ?? null,
        }),
    },
  },
})

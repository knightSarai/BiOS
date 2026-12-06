import { createFileRoute } from "@tanstack/react-router"
import { handleFileServe } from "@/files/server-handlers"
import { userSessionMiddleware } from "../../middlewares"

export const Route = createFileRoute("/f/$")({
  server: {
    middleware: [userSessionMiddleware],
    handlers: {
      GET: ({ request, params, context }) =>
        handleFileServe(request, params._splat ?? "", {
          sessionUserId: context.user?.id ?? null,
        }),
    },
  },
})

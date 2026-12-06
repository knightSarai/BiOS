import { createFileRoute } from "@tanstack/react-router"
import { handleAppOriginFileServe } from "@/files/server-handlers"
import { userSessionMiddleware } from "../../../middlewares"

export const Route = createFileRoute("/api/files/$")({
  server: {
    middleware: [userSessionMiddleware],
    handlers: {
      GET: ({ request, params, context }) =>
        handleAppOriginFileServe(request, params._splat ?? "", {
          sessionUserId: context.user?.id ?? null,
        }),
    },
  },
})

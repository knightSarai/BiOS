import { createDataContext } from "@knight-os/server/trpc"
import { dataRouter } from "@knight-os/data/router"
import { createFileRoute } from "@tanstack/react-router"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { userSessionMiddleware } from "../../middlewares"

const handle = ({
  request,
  context,
}: {
  request: Request
  context: Parameters<typeof createDataContext>[0]
}) =>
  fetchRequestHandler({
    req: request,
    router: dataRouter,
    endpoint: "/api/data",
    createContext: () =>
      createDataContext({ user: context.user, session: context.session }),
  })

export const Route = createFileRoute("/api/data/$")({
  server: {
    middleware: [userSessionMiddleware],
    handlers: {
      GET: handle,
      POST: handle,
    },
  },
})

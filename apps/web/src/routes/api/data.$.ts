import { logger } from "@knight-os/server/services"
import { createDataContext, releaseAfterResponse } from "@knight-os/server/trpc"
import { dataRouter } from "@knight-os/data/router"
import { createFileRoute } from "@tanstack/react-router"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { userSessionMiddleware } from "../../middlewares"

const handle = async ({
  request,
  context,
}: {
  request: Request
  context: Parameters<typeof createDataContext>[0]
}) => {
  const dataContext = createDataContext({
    user: context.user,
    session: context.session,
  })
  try {
    const response = await fetchRequestHandler({
      req: request,
      router: dataRouter,
      endpoint: "/api/data",
      createContext: () => dataContext,
      onError: ({ error, path, type }) => {
        const details = { err: error, path, type, code: error.code }
        if (error.code === "INTERNAL_SERVER_ERROR") {
          logger.error(details, "Data request failed")
        } else {
          logger.warn(details, "Data request rejected")
        }
      },
    })
    return releaseAfterResponse(response, dataContext.release)
  } catch (error) {
    dataContext.release()
    throw error
  }
}

export const Route = createFileRoute("/api/data/$")({
  server: {
    middleware: [userSessionMiddleware],
    handlers: {
      GET: handle,
      POST: handle,
    },
  },
})

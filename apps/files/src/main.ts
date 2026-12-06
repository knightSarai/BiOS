import { logger, resolveFilesBaseUrl, resolveFilesPort } from "@knight-os/server/files-server"
import { resolveAppOrigin } from "./handler"
import { createNodeFilesServer } from "./server"

const port = resolveFilesPort()
const host = process.env.FILES_HOST?.trim() || undefined
const filesBaseUrl = resolveFilesBaseUrl()
const server = createNodeFilesServer()

const onListening = () =>
  logger.info(
    { port, host: host ?? "::", filesBaseUrl, appOrigin: resolveAppOrigin() },
    `Files server listening on ${filesBaseUrl}`
  )

// Without a host Node binds dual-stack, so uploads.bios.localhost answers on ::1 as well as 127.0.0.1.
if (host === undefined) server.listen(port, onListening)
else server.listen(port, host, onListening)

let shuttingDown = false
const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) return
  shuttingDown = true
  logger.info({ signal }, "Files server shutting down")
  server.closeAllConnections()
  server.close(() => process.exit(0))
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

import { handleWorkspaceMcpRequest } from "@knight-os/server/mcp"
import { createFileRoute } from "@tanstack/react-router"

const handle = ({ request }: { request: Request }) =>
  handleWorkspaceMcpRequest(request)

export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      GET: handle,
      POST: handle,
      DELETE: handle,
      OPTIONS: handle,
    },
  },
})

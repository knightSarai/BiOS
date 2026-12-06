import { createFileRoute } from "@tanstack/react-router"
import { handleLocalUploadPut } from "@/files/server-handlers"

export const Route = createFileRoute("/api/files/upload/$token")({
  server: {
    handlers: {
      PUT: ({ request, params }) => handleLocalUploadPut(request, params.token),
    },
  },
})

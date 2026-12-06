import type { AuthSession, AuthUser } from "@knight-os/auth"
import { getWorkspaceMembership } from "@knight-os/auth/data-access"
import { UnauthorizedError } from "@knight-os/core/errors"
import type { DataContext } from "@knight-os/data/router"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import { WorkspaceNotFoundError } from "./procedures"

export type LeasedDataContext = DataContext & { release: () => void }

export const createDataContext = ({
  user,
  session,
  registry = workspaceRegistry,
}: {
  user: AuthUser | null
  session: AuthSession | null
  registry?: Pick<WorkspaceRegistry, "acquire">
}): LeasedDataContext => {
  const releases: Array<() => void> = []

  return {
    resolveWorkspace: async (slug) => {
      if (!user || !session) throw new UnauthorizedError("You must be signed in")

      const membership = await getWorkspaceMembership(user.id, slug)
      if (!membership) throw new WorkspaceNotFoundError()

      const { database, release } = await registry.acquire(
        membership.workspace.id
      )
      releases.push(release)

      return {
        id: membership.workspace.id,
        slug: membership.workspace.slug,
        db: database.db,
        withTransaction: database.withTransaction,
      }
    },
    release: () => {
      for (const release of releases.splice(0)) release()
    },
  }
}

// Releases the request's workspace leases once the (possibly streamed) body is fully sent
// or cancelled, since batched procedures keep running after the handler returns.
export const releaseAfterResponse = (
  response: Response,
  release: () => void
): Response => {
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          release()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        controller.error(error)
        release()
      }
    },
    cancel: async (reason) => {
      release()
      await reader.cancel(reason)
    },
  })
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

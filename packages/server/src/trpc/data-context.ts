import type { AuthSession, AuthUser } from "@knight-os/auth"
import { getWorkspaceMembership } from "@knight-os/auth/data-access"
import { UnauthorizedError } from "@knight-os/core/errors"
import type { DataContext } from "@knight-os/data/router"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import { WorkspaceNotFoundError } from "./procedures"

export const createDataContext = ({
  user,
  session,
  registry = workspaceRegistry,
}: {
  user: AuthUser | null
  session: AuthSession | null
  registry?: Pick<WorkspaceRegistry, "ensure">
}): DataContext => ({
  resolveWorkspace: async (slug) => {
    if (!user || !session) throw new UnauthorizedError("You must be signed in")

    const membership = await getWorkspaceMembership(user.id, slug)
    if (!membership) throw new WorkspaceNotFoundError()

    const { db, withTransaction } = await registry.ensure(
      membership.workspace.id
    )

    return {
      id: membership.workspace.id,
      slug: membership.workspace.slug,
      db,
      withTransaction,
    }
  },
})

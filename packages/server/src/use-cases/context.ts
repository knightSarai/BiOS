import type { AppDBOrTx } from "#db"
import type { WorkspaceRegistry } from "#db/workspace-registry"
import type { RepositoryContext } from "#data-access/context"
import type { AppLogger } from "#services"

export type UserContext = RepositoryContext & {
  db: AppDBOrTx
  workspaceRegistry: Pick<WorkspaceRegistry, "ensure">
  headers: Headers
  logger: AppLogger
}

import { randomUUID } from "node:crypto"
import type { AuthSession, AuthUser } from "@knight-os/auth"
import {
  workspaceRegistry,
  type WorkspaceRegistry,
} from "#db/workspace-registry"
import { blobStore, logger, type BlobStore } from "#services"

export const createTRPCContext = (opts: {
  headers: Headers
  session: AuthSession | null
  user: AuthUser | null
  requestId?: string
  workspaceRegistry?: WorkspaceRegistry
  blobStore?: BlobStore
}) => {
  const requestId = opts.requestId ?? randomUUID()

  return {
    headers: opts.headers,
    user: opts.user,
    session: opts.session,
    requestId,
    workspaceRegistry: opts.workspaceRegistry ?? workspaceRegistry,
    blobStore: opts.blobStore ?? blobStore,
    logger: logger.child({
      requestId,
      ...(opts.user && { userId: opts.user.id }),
    }),
  }
}

export type TRPCContext = ReturnType<typeof createTRPCContext>

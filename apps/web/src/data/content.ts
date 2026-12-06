import type { QueryClient } from "@tanstack/react-query"
import type { ContentOwner } from "@knight-os/data/schema"
import { dataKeys } from "./keys"
import { invalidateAll } from "./optimistic"

// The server derives a title, excerpt, mentions and file references from a body, which show
// on lists, the notebook, backlinks and every tray's "used elsewhere" state.
const derivedKeys = (workspace: string, owner: ContentOwner) =>
  owner.kind === "document"
    ? [
        dataKeys.documents(workspace),
        dataKeys.notebook(workspace),
        dataKeys.fileOwnerLists(workspace),
      ]
    : [
        dataKeys.activities(workspace),
        dataKeys.routines(workspace),
        dataKeys.notebook(workspace),
        dataKeys.fileOwnerLists(workspace),
      ]

const invalidateDerived = (
  queryClient: QueryClient,
  workspace: string,
  owner: ContentOwner
) => invalidateAll(queryClient, derivedKeys(workspace, owner))

export { derivedKeys, invalidateDerived }

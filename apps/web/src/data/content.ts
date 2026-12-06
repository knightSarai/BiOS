import type { QueryClient } from "@tanstack/react-query"
import type { ContentOwner } from "@knight-os/data/schema"
import { dataKeys } from "./keys"
import { invalidateAll } from "./optimistic"

// The server derives a title, excerpt and mentions from a body, which show on lists, the
// notebook and backlinks.
const derivedKeys = (workspace: string, owner: ContentOwner) =>
  owner.kind === "document"
    ? [dataKeys.documents(workspace), dataKeys.notebook(workspace)]
    : [
        dataKeys.activities(workspace),
        dataKeys.routines(workspace),
        dataKeys.notebook(workspace),
      ]

const invalidateDerived = (
  queryClient: QueryClient,
  workspace: string,
  owner: ContentOwner
) => invalidateAll(queryClient, derivedKeys(workspace, owner))

export { derivedKeys, invalidateDerived }

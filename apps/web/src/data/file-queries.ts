import { queryOptions } from "@tanstack/react-query"
import type { FileOwnerKey } from "@knight-os/data/domain"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"

const fileQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.fileDetail(workspace, id),
    queryFn: () => dataClient.files.get.query({ workspace, id }),
  })

const filesByIdsQuery = (workspace: string, ids: readonly string[]) =>
  queryOptions({
    queryKey: dataKeys.fileBatch(workspace, ids),
    queryFn: () => dataClient.files.byIds.query({ workspace, ids: [...ids] }),
  })

const ownerFilesQuery = (workspace: string, ownerKey: FileOwnerKey) =>
  queryOptions({
    queryKey: dataKeys.fileOwnerList(workspace, ownerKey),
    queryFn: () => dataClient.files.forOwner.query({ workspace, ownerKey }),
  })

export { fileQuery, filesByIdsQuery, ownerFilesQuery }

import { now, parseUtc } from "@knight-os/core/datetime"
import { queryOptions } from "@tanstack/react-query"
import { isStalledPendingFile, type FileOwnerKey } from "@knight-os/data/domain"
import { dataClient } from "@/trpc/data-client"
import type { FileDetail } from "./types"
import { dataKeys } from "./keys"

const PENDING_POLL_MS = 2000
// A collaborator's block can arrive before its upload's row is committed, so a missing file
// is asked for a few more times (about 10 seconds) before it counts as gone.
const MISSING_FILE_POLLS = 5

const pollIntervalOf = (data: FileDetail | null | undefined, dataUpdateCount: number) => {
  if (data === null) return dataUpdateCount <= MISSING_FILE_POLLS ? PENDING_POLL_MS : false
  if (data?.status !== "pending") return false
  return isStalledPendingFile(data, parseUtc(now())) ? false : PENDING_POLL_MS
}

const fileQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.fileDetail(workspace, id),
    queryFn: () => dataClient.files.get.query({ workspace, id }),
    // Another device's upload finishes without telling this one, so a pending row is polled
    // until it is ready or has stalled.
    refetchInterval: (query) => pollIntervalOf(query.state.data, query.state.dataUpdateCount),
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

export { fileQuery, filesByIdsQuery, ownerFilesQuery, pollIntervalOf }

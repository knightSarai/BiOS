import type { FileOwnerKey } from "@knight-os/data/domain"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"
import { patch, useOptimisticMutation } from "./optimistic"
import type { OwnerFiles } from "./types"

type FileLink = { fileId: string; ownerKey: FileOwnerKey }

const ownerListPatch = (
  workspace: string,
  ownerKey: FileOwnerKey,
  change: (rows: OwnerFiles) => OwnerFiles
) => patch<OwnerFiles>(dataKeys.fileOwnerList(workspace, ownerKey), change)

const useAttachFile = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (link: FileLink) =>
      dataClient.files.attach.mutate({ workspace, ...link }),
    invalidates: ({ ownerKey }) => [
      dataKeys.fileOwnerList(workspace, ownerKey),
    ],
  })

const useDetachFile = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (link: FileLink) =>
      dataClient.files.detach.mutate({ workspace, ...link }),
    patches: ({ fileId, ownerKey }) => [
      ownerListPatch(workspace, ownerKey, (rows) =>
        rows.filter((row) => row.file.id !== fileId)
      ),
    ],
    invalidates: ({ ownerKey }) => [
      dataKeys.fileOwnerList(workspace, ownerKey),
    ],
  })

const useReorderOwnerFiles = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (input: { ownerKey: FileOwnerKey; fileIds: string[] }) =>
      dataClient.files.reorderForOwner.mutate({ workspace, ...input }),
    patches: ({ ownerKey, fileIds }) => [
      ownerListPatch(workspace, ownerKey, (rows) => {
        const order = new Map(fileIds.map((id, index) => [id, index]))
        return [...rows].sort(
          (a, b) =>
            (order.get(a.file.id) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(b.file.id) ?? Number.MAX_SAFE_INTEGER)
        )
      }),
    ],
    invalidates: ({ ownerKey }) => [
      dataKeys.fileOwnerList(workspace, ownerKey),
    ],
  })

// A deleted file drops out of every tray and lookup, so every file query is read again.
const useDeleteFile = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id }: { id: string }) =>
      dataClient.files.delete.mutate({ workspace, id }),
    patches: ({ id }) => [
      patch<OwnerFiles>(dataKeys.fileOwnerLists(workspace), (rows) =>
        rows.filter((row) => row.file.id !== id)
      ),
    ],
    invalidates: () => [dataKeys.files(workspace)],
  })

const useRestoreFile = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id }: { id: string }) =>
      dataClient.files.restore.mutate({ workspace, id }),
    invalidates: () => [dataKeys.files(workspace)],
  })

export {
  useAttachFile,
  useDeleteFile,
  useDetachFile,
  useReorderOwnerFiles,
  useRestoreFile,
}

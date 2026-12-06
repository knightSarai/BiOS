import { now, parseUtc } from "@knight-os/core/datetime"
import {
  keyBetween,
  subtreeFolderIds,
  type Owner,
  type OwnerKey,
} from "@knight-os/data/domain"
import type { DocumentRow } from "@knight-os/data/schema"
import { pullActiveContent } from "@/editor/active-providers"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"
import { patch, useOptimisticMutation, type Patch } from "./optimistic"
import type {
  DocumentDetails,
  DocumentMove,
  DocumentSummary,
  EntityDocuments,
  FolderMove,
  NotebookTree,
  OwnerSummary,
} from "./types"

type TreeFolder = NotebookTree["folders"][number]
type FolderDetail = { folder: TreeFolder; path: TreeFolder[] } | null

// Notebook changes touch the tree, entity pages and backlinks, so all of it is read again.
const notebookKeys = (workspace: string) => [
  dataKeys.notebook(workspace),
  dataKeys.documents(workspace),
]

const treePatch = (
  workspace: string,
  change: (tree: NotebookTree) => NotebookTree
) => patch<NotebookTree>(dataKeys.notebookTree(workspace), change)

const lastSortKeyIn = (rows: readonly { sortKey: string }[]) =>
  rows.reduce<string | null>(
    (max, row) => (max === null || row.sortKey > max ? row.sortKey : max),
    null
  )

const newDocumentRow = (
  id: string,
  folderId: string,
  sortKey: string,
  source?: DocumentRow
): DocumentRow => {
  const timestamp = parseUtc(now())
  return {
    id,
    workspaceId: "",
    title: source?.title ?? "",
    folderId,
    sortKey,
    icon: source?.icon ?? null,
    excerpt: source?.excerpt ?? "",
    derivedFrom: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

const documentPatches = (
  workspace: string,
  id: string,
  change: (document: DocumentRow) => DocumentRow,
  summary: (document: DocumentSummary) => DocumentSummary
): Patch[] => [
  treePatch(workspace, (tree) => ({
    ...tree,
    documents: tree.documents.map((document) =>
      document.id === id ? change(document) : document
    ),
  })),
  patch<DocumentRow[]>(dataKeys.documentList(workspace), (documents) =>
    documents.map((document) =>
      document.id === id ? change(document) : document
    )
  ),
  patch<DocumentRow | null>(
    dataKeys.documentDetail(workspace, id),
    (document) => (document ? change(document) : document)
  ),
  patch<DocumentDetails>(dataKeys.documentInfo(workspace, id), (details) =>
    details ? { ...details, document: summary(details.document) } : details
  ),
  patch<EntityDocuments>(dataKeys.entityDocumentLists(workspace), (lists) => ({
    ...lists,
    inFolder: lists.inFolder.map((row) => (row.id === id ? summary(row) : row)),
    attached: lists.attached.map((row) => (row.id === id ? summary(row) : row)),
  })),
]

const documentRemovalPatches = (
  workspace: string,
  removed: ReadonlySet<string>
): Patch[] => [
  treePatch(workspace, (tree) => ({
    ...tree,
    documents: tree.documents.filter((document) => !removed.has(document.id)),
  })),
  patch<DocumentRow[]>(dataKeys.documentList(workspace), (documents) =>
    documents.filter((document) => !removed.has(document.id))
  ),
  patch<EntityDocuments>(dataKeys.entityDocumentLists(workspace), (lists) => ({
    ...lists,
    inFolder: lists.inFolder.filter((row) => !removed.has(row.id)),
    attached: lists.attached.filter((row) => !removed.has(row.id)),
  })),
]

const folderPatches = (
  workspace: string,
  id: string,
  change: (folder: TreeFolder) => TreeFolder
): Patch[] => [
  treePatch(workspace, (tree) => ({
    ...tree,
    folders: tree.folders.map((folder) =>
      folder.id === id ? change(folder) : folder
    ),
  })),
  patch<FolderDetail>(dataKeys.folders(workspace), (detail) =>
    detail
      ? {
          folder:
            detail.folder.id === id ? change(detail.folder) : detail.folder,
          path: detail.path.map((folder) =>
            folder.id === id ? change(folder) : folder
          ),
        }
      : detail
  ),
]

const useCreateNotebookDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, folderId }: { id: string; folderId: string }) =>
      dataClient.documents.create.mutate({ workspace, id, folderId }),
    patches: ({ id, folderId }) => [
      treePatch(workspace, (tree) => {
        const siblings = tree.documents.filter(
          (document) => document.folderId === folderId
        )
        const sortKey = keyBetween(lastSortKeyIn(siblings), null)
        return {
          ...tree,
          documents: [...tree.documents, newDocumentRow(id, folderId, sortKey)],
        }
      }),
    ],
    invalidates: () => notebookKeys(workspace),
  })

const useCreateDocumentFor = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ owner, documentId }: { owner: Owner; documentId: string }) =>
      dataClient.notebook.createDocumentFor.mutate({
        workspace,
        owner: { kind: owner.kind, id: owner.id },
        documentId,
      }),
    invalidates: () => notebookKeys(workspace),
  })

const useCreateFolder = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (folder: { id: string; parentId: string; name: string }) =>
      dataClient.folders.create.mutate({ workspace, ...folder }),
    patches: ({ id, parentId, name }) => [
      treePatch(workspace, (tree) => {
        const timestamp = parseUtc(now())
        const siblings = tree.folders.filter(
          (folder) => folder.parentId === parentId
        )
        return {
          ...tree,
          folders: [
            ...tree.folders,
            {
              id,
              workspaceId: "",
              parentId,
              name: name.trim(),
              sortKey: keyBetween(lastSortKeyIn(siblings), null),
              role: "plain",
              ownerKey: null,
              followsOwner: false,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ],
        }
      }),
    ],
    invalidates: () => notebookKeys(workspace),
  })

const useRenameFolder = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      dataClient.folders.rename.mutate({ workspace, id, name }),
    patches: ({ id, name }) =>
      folderPatches(workspace, id, (folder) => ({
        ...folder,
        name: name.trim() || folder.name,
      })),
    invalidates: () => notebookKeys(workspace),
  })

const ownerLabel = (owner: OwnerSummary) =>
  owner.kind === "activity"
    ? `${owner.activityKey} ${owner.title}`
    : owner.title

const useMoveDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (move: {
      documentId: string
      folderId: string
      sortKey?: string
    }) => dataClient.documents.move.mutate({ workspace, ...move }),
    patches: ({ documentId, folderId, sortKey }) => [
      treePatch(workspace, (tree) => ({
        ...tree,
        documents: tree.documents.map((document) =>
          document.id === documentId
            ? {
                ...document,
                folderId,
                sortKey:
                  sortKey ??
                  keyBetween(
                    lastSortKeyIn(
                      tree.documents.filter((row) => row.folderId === folderId)
                    ),
                    null
                  ),
              }
            : document
        ),
      })),
    ],
    invalidates: () => notebookKeys(workspace),
  })

const useRenameDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      dataClient.documents.rename.mutate({ workspace, id, title }),
    patches: ({ id, title }) =>
      documentPatches(
        workspace,
        id,
        (document) => ({ ...document, title: title.trim() }),
        (summary) => ({ ...summary, title: title.trim() })
      ),
    onSuccess: (_, { id }) => pullActiveContent({ kind: "document", id }),
    invalidates: () => notebookKeys(workspace),
  })

const useUndoDocumentMove = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (move: DocumentMove) =>
      dataClient.documents.undoMove.mutate({ workspace, move }),
    patches: (move) => [
      treePatch(workspace, (tree) => ({
        ...tree,
        documents: tree.documents.map((document) =>
          document.id === move.documentId
            ? { ...document, ...move.previous }
            : document
        ),
      })),
    ],
    invalidates: () => notebookKeys(workspace),
  })

const useMoveFolder = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (move: {
      folderId: string
      parentId: string
      sortKey?: string
    }) => dataClient.folders.move.mutate({ workspace, ...move }),
    patches: ({ folderId, parentId, sortKey }) => [
      treePatch(workspace, (tree) => ({
        ...tree,
        folders: tree.folders.map((folder) =>
          folder.id === folderId
            ? {
                ...folder,
                parentId,
                sortKey:
                  sortKey ??
                  keyBetween(
                    lastSortKeyIn(
                      tree.folders.filter((row) => row.parentId === parentId)
                    ),
                    null
                  ),
              }
            : folder
        ),
      })),
    ],
    invalidates: () => notebookKeys(workspace),
    onError: () => undefined,
  })

const useUndoFolderMove = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (move: FolderMove) =>
      dataClient.folders.undoMove.mutate({ workspace, move }),
    patches: (move) =>
      folderPatches(workspace, move.folderId, (folder) => ({
        ...folder,
        ...move.previous,
      })),
    invalidates: () => notebookKeys(workspace),
  })

const useReorderFolder = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, sortKey }: { id: string; sortKey: string }) =>
      dataClient.folders.reorder.mutate({ workspace, id, sortKey }),
    patches: ({ id, sortKey }) =>
      folderPatches(workspace, id, (folder) => ({ ...folder, sortKey })),
    invalidates: () => notebookKeys(workspace),
  })

const useDeleteDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (documentId: string) =>
      dataClient.documents.delete.mutate({ workspace, id: documentId }),
    patches: (documentId) =>
      documentRemovalPatches(workspace, new Set([documentId])),
    onSuccess: (_, documentId, queryClient) =>
      queryClient.removeQueries({
        queryKey: dataKeys.documentDetail(workspace, documentId),
      }),
    invalidates: () => notebookKeys(workspace),
  })

// Everything under the folder disappears with it.
const folderSubtree = (tree: NotebookTree, folderId: string) => {
  const folderIds = new Set(subtreeFolderIds(folderId, tree.folders))
  const documentIds = new Set(
    tree.documents
      .filter((document) => folderIds.has(document.folderId))
      .map((document) => document.id)
  )
  return { folderIds, documentIds }
}

const useDeleteFolder = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (folderId: string) =>
      dataClient.folders.delete.mutate({ workspace, id: folderId }),
    patches: (folderId, queryClient) => {
      const tree = queryClient.getQueryData<NotebookTree>(
        dataKeys.notebookTree(workspace)
      )
      if (!tree) return []
      const { folderIds, documentIds } = folderSubtree(tree, folderId)
      return [
        treePatch(workspace, (current) => ({
          ...current,
          folders: current.folders.filter(
            (folder) => !folderIds.has(folder.id)
          ),
        })),
        ...documentRemovalPatches(workspace, documentIds),
      ]
    },
    invalidates: () => notebookKeys(workspace),
  })

type DeletedItem = { kind: "document" | "folder"; id: string }

const useRestoreDeleted = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ kind, id }: DeletedItem) =>
      kind === "document"
        ? dataClient.documents.restore.mutate({ workspace, id })
        : dataClient.folders.restore.mutate({ workspace, id }),
    invalidates: () => notebookKeys(workspace),
  })

const useDuplicateDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, copyId }: { id: string; copyId: string }) =>
      dataClient.documents.duplicate.mutate({ workspace, id, copyId }),
    patches: ({ id, copyId }) => [
      treePatch(workspace, (tree) => {
        const source = tree.documents.find((document) => document.id === id)
        if (!source) return tree
        const next = tree.documents
          .filter(
            (row) =>
              row.folderId === source.folderId && row.sortKey > source.sortKey
          )
          .map((row) => row.sortKey)
          .sort()[0]
        return {
          ...tree,
          documents: [
            ...tree.documents,
            newDocumentRow(
              copyId,
              source.folderId,
              keyBetween(source.sortKey, next ?? null),
              source
            ),
          ],
        }
      }),
    ],
    invalidates: () => notebookKeys(workspace),
  })

const useSetDocumentIcon = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({
      documentId,
      icon,
    }: {
      documentId: string
      icon: string | null
    }) =>
      dataClient.documents.setIcon.mutate({ workspace, id: documentId, icon }),
    patches: ({ documentId, icon }) =>
      documentPatches(
        workspace,
        documentId,
        (document) => ({ ...document, icon }),
        (summary) => ({ ...summary, icon })
      ),
    invalidates: () => notebookKeys(workspace),
  })

const useAttachDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (link: { documentId: string; ownerKey: OwnerKey }) =>
      dataClient.notebook.attach.mutate({ workspace, ...link }),
    invalidates: () => notebookKeys(workspace),
  })

const useDetachDocument = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (link: { documentId: string; ownerKey: OwnerKey }) =>
      dataClient.notebook.detach.mutate({ workspace, ...link }),
    patches: ({ documentId, ownerKey }) => [
      patch<EntityDocuments>(
        [...dataKeys.entityDocumentLists(workspace), ownerKey],
        (lists) => ({
          ...lists,
          attached: lists.attached.filter((row) => row.id !== documentId),
        })
      ),
    ],
    invalidates: () => notebookKeys(workspace),
  })

export { folderSubtree, ownerLabel }
export {
  useAttachDocument,
  useCreateDocumentFor,
  useCreateFolder,
  useCreateNotebookDocument,
  useDeleteDocument,
  useDeleteFolder,
  useDetachDocument,
  useDuplicateDocument,
  useMoveDocument,
  useMoveFolder,
  useRenameDocument,
  useRenameFolder,
  useReorderFolder,
  useRestoreDeleted,
  useSetDocumentIcon,
  useUndoDocumentMove,
  useUndoFolderMove,
}
export type { DeletedItem }

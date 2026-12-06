import { queryOptions } from "@tanstack/react-query"
import type { Owner } from "@knight-os/data/domain"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"

const documentListQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.documentList(workspace),
    queryFn: () => dataClient.documents.list.query({ workspace }),
  })

const documentQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.documentDetail(workspace, id),
    queryFn: () => dataClient.documents.byId.query({ workspace, id }),
  })

const notebookTreeQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.notebookTree(workspace),
    queryFn: () => dataClient.notebook.tree.query({ workspace }),
  })

const folderQuery = (workspace: string, folderId: string) =>
  queryOptions({
    queryKey: dataKeys.folder(workspace, folderId),
    queryFn: () => dataClient.folders.byId.query({ workspace, id: folderId }),
  })

const documentDetailsQuery = (workspace: string, documentId: string) =>
  queryOptions({
    queryKey: dataKeys.documentInfo(workspace, documentId),
    queryFn: () =>
      dataClient.notebook.documentDetails.query({ workspace, documentId }),
  })

const entityDocumentsQuery = (workspace: string, owner: Owner) =>
  queryOptions({
    queryKey: dataKeys.entityDocuments(workspace, owner),
    queryFn: () =>
      dataClient.notebook.entityDocuments.query({
        workspace,
        owner: { kind: owner.kind, id: owner.id },
      }),
  })

const ownersQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.owners(workspace),
    queryFn: () => dataClient.notebook.owners.query({ workspace }),
  })

export {
  documentDetailsQuery,
  documentListQuery,
  documentQuery,
  entityDocumentsQuery,
  folderQuery,
  notebookTreeQuery,
  ownersQuery,
}

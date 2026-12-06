import { useQueryClient } from "@tanstack/react-query"
import { useNavigate, useRouter } from "@tanstack/react-router"
import { useSetAtom } from "jotai"
import { toast } from "sonner"
import { copyToClipboard } from "@layout/core/copy-to-clipboard"
import { uuidV7 } from "@knight-os/data/domain"
import { dataKeys } from "@/data/keys"
import {
  folderSubtree,
  useCreateFolder,
  useCreateNotebookDocument,
  useDeleteDocument,
  useDeleteFolder,
  useDuplicateDocument,
  useMoveDocument,
  useMoveFolder,
  useRenameDocument,
  useRenameFolder,
  useRestoreDeleted,
  useUndoDocumentMove,
  useUndoFolderMove,
} from "@/data/notebook-mutations"
import type { NotebookTree } from "@/data/types"
import { getUserFacingErrorMessage } from "@/lib/errors"
import { expandedFoldersAtom, renamingAtom } from "./atoms"

type NotebookWorkspace = { slug: string }

const useNotebookActions = (workspace: NotebookWorkspace) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const router = useRouter()
  const setExpanded = useSetAtom(expandedFoldersAtom)
  const setRenaming = useSetAtom(renamingAtom)
  const createDocument = useCreateNotebookDocument(workspace.slug)
  const createFolder = useCreateFolder(workspace.slug)
  const renameFolder = useRenameFolder(workspace.slug)
  const renameDocument = useRenameDocument(workspace.slug)
  const moveDocument = useMoveDocument(workspace.slug)
  const undoDocumentMove = useUndoDocumentMove(workspace.slug)
  const moveFolder = useMoveFolder(workspace.slug)
  const undoFolderMove = useUndoFolderMove(workspace.slug)
  const deleteDocument = useDeleteDocument(workspace.slug)
  const deleteFolder = useDeleteFolder(workspace.slug)
  const restore = useRestoreDeleted(workspace.slug)
  const duplicate = useDuplicateDocument(workspace.slug)

  const expandAll = (folderIds: string[]) =>
    setExpanded((current) => {
      const open = current[workspace.slug] ?? []
      const added = folderIds.filter((id) => !open.includes(id))
      return added.length === 0
        ? current
        : { ...current, [workspace.slug]: [...open, ...added] }
    })

  const expand = (folderId: string) => expandAll([folderId])

  const collapse = (folderId: string) =>
    setExpanded((current) => ({
      ...current,
      [workspace.slug]: (current[workspace.slug] ?? []).filter(
        (id) => id !== folderId
      ),
    }))

  const openDocument = (documentId: string) =>
    navigate({
      to: "/$workspace/documents/$documentId",
      params: { workspace: workspace.slug, documentId },
    })

  const newDocument = async (folderId: string) => {
    const documentId = uuidV7()
    expand(folderId)
    await createDocument.mutateAsync({ id: documentId, folderId })
    await openDocument(documentId)
    await openDocument(documentId)
  }

  const newFolder = async (parentId: string) => {
    const id = uuidV7()
    expand(parentId)
    setRenaming({ kind: "folder", id })
    await createFolder.mutateAsync({ id, parentId, name: "Untitled folder" })
  }

  const rename = (kind: "folder" | "document", id: string, name: string) =>
    kind === "folder"
      ? renameFolder.mutateAsync({ id, name })
      : renameDocument.mutateAsync({ id, title: name })

  const moveDocumentTo = async (
    documentId: string,
    folderId: string,
    sortKey?: string
  ) => {
    const result = await moveDocument.mutateAsync({
      documentId,
      folderId,
      sortKey,
    })
    if (!result) return
    expand(folderId)
    toast(`Moved to ${result.targetLabel}`, {
      description: result.attachedLabel
        ? `Still attached to ${result.attachedLabel}`
        : undefined,
      action: {
        label: "Undo",
        onClick: () => undoDocumentMove.mutate(result.move),
      },
    })
  }

  const moveFolderTo = async (
    folderId: string,
    parentId: string,
    sortKey?: string
  ) => {
    try {
      const result = await moveFolder.mutateAsync({
        folderId,
        parentId,
        sortKey,
      })
      if (!result) return
      expand(parentId)
      toast(`Moved to ${result.targetLabel}`, {
        action: {
          label: "Undo",
          onClick: () => undoFolderMove.mutate(result.move),
        },
      })
    } catch (error) {
      toast.error(getUserFacingErrorMessage(error))
    }
  }

  // Counted from the tree on screen before it goes, since the server answers with the id only.
  const documentsUnder = (folderId: string) => {
    const tree = queryClient.getQueryData<NotebookTree>(
      dataKeys.notebookTree(workspace.slug)
    )
    return tree ? folderSubtree(tree, folderId).documentIds.size : 0
  }

  const remove = async (
    kind: "folder" | "document",
    id: string,
    title: string
  ) => {
    const count = kind === "folder" ? documentsUnder(id) : 0
    const deleted =
      kind === "folder"
        ? await deleteFolder.mutateAsync(id)
        : await deleteDocument.mutateAsync(id)
    if (!deleted) return
    toast.success(
      count > 0
        ? `Deleted ${title} and ${count} ${count === 1 ? "document" : "documents"}`
        : `Deleted ${title}`,
      {
        action: {
          label: "Undo",
          onClick: () => restore.mutate({ kind, id: deleted.id }),
        },
      }
    )
  }

  const duplicateDocument = async (documentId: string) => {
    const copyId = uuidV7()
    const copy = await duplicate.mutateAsync({ id: documentId, copyId })
    if (copy) await openDocument(copy.id)
  }

  const linkTo = (kind: "folder" | "document", id: string) => {
    const { href } =
      kind === "document"
        ? router.buildLocation({
            to: "/$workspace/documents/$documentId",
            params: { workspace: workspace.slug, documentId: id },
          })
        : router.buildLocation({
            to: "/$workspace/notebook/folders/$folderId",
            params: { workspace: workspace.slug, folderId: id },
          })
    return new URL(href, document.baseURI).href
  }

  const copyLink = (kind: "folder" | "document", id: string) =>
    copyToClipboard(linkTo(kind, id), "Link")

  return {
    collapse,
    copyLink,
    duplicateDocument,
    expand,
    expandAll,
    moveDocumentTo,
    moveFolderTo,
    newDocument,
    newFolder,
    remove,
    rename,
  }
}

export { useNotebookActions }
export type { NotebookWorkspace }

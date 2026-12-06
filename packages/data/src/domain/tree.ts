import type { OwnerKey } from "./owners"

// Top-level items point at this parent id rather than null, which IndexedDB can't index.
export const ROOT_FOLDER_ID = "root"

export const FOLDER_ROLES = ["plain", "areas", "goals", "area-activities"] as const

export type FolderRole = (typeof FOLDER_ROLES)[number]

export type TreeFolder = {
  id: string
  parentId: string
  name: string
  sortKey: string
  role: FolderRole
  ownerKey: OwnerKey | null
}

export type TreeDocument = {
  id: string
  folderId: string
  title: string
  sortKey: string
  icon: string | null
}

export type NotebookTreeNode<F extends TreeFolder, D extends TreeDocument> =
  | { kind: "folder"; folder: F; children: NotebookTreeNode<F, D>[] }
  | { kind: "document"; document: D }

const compareNodes = <F extends TreeFolder, D extends TreeDocument>(
  a: NotebookTreeNode<F, D>,
  b: NotebookTreeNode<F, D>
) => {
  if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1
  const keyA = a.kind === "folder" ? a.folder.sortKey : a.document.sortKey
  const keyB = b.kind === "folder" ? b.folder.sortKey : b.document.sortKey
  if (keyA !== keyB) return keyA < keyB ? -1 : 1
  const nameA = a.kind === "folder" ? a.folder.name : a.document.title
  const nameB = b.kind === "folder" ? b.folder.name : b.document.title
  return nameA.localeCompare(nameB)
}

export const buildTree = <F extends TreeFolder, D extends TreeDocument>(
  folders: F[],
  documents: D[]
) => {
  const childrenOf = new Map<string, NotebookTreeNode<F, D>[]>()
  const push = (parentId: string, node: NotebookTreeNode<F, D>) => {
    const siblings = childrenOf.get(parentId) ?? []
    siblings.push(node)
    childrenOf.set(parentId, siblings)
  }
  const folderIds = new Set(folders.map((folder) => folder.id))
  const nodes = new Map<string, NotebookTreeNode<F, D> & { kind: "folder" }>()
  for (const folder of folders) {
    const node = { kind: "folder" as const, folder, children: [] }
    nodes.set(folder.id, node)
    push(folderIds.has(folder.parentId) ? folder.parentId : ROOT_FOLDER_ID, node)
  }
  for (const document of documents) {
    push(folderIds.has(document.folderId) ? document.folderId : ROOT_FOLDER_ID, {
      kind: "document",
      document,
    })
  }
  for (const [parentId, siblings] of childrenOf) {
    siblings.sort(compareNodes)
    const parent = nodes.get(parentId)
    if (parent) parent.children = siblings
  }
  return childrenOf.get(ROOT_FOLDER_ID) ?? []
}

export const foldersInTreeOrder = <F extends TreeFolder>(folders: F[]) => {
  const ordered: { folder: F; depth: number }[] = []
  const walk = (nodes: NotebookTreeNode<F, TreeDocument>[], depth: number) => {
    for (const node of nodes) {
      if (node.kind !== "folder") continue
      ordered.push({ folder: node.folder, depth })
      walk(node.children, depth + 1)
    }
  }
  walk(buildTree<F, TreeDocument>(folders, []), 0)
  return ordered
}

export const indexFolders = <F extends TreeFolder>(folders: readonly F[]) =>
  new Map(folders.map((folder) => [folder.id, folder]))

export const pathTo = <F extends TreeFolder>(folderId: string, byId: ReadonlyMap<string, F>) => {
  const path: F[] = []
  const seen = new Set<string>()
  let current = byId.get(folderId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = byId.get(current.parentId)
  }
  return path
}

// Areas, Goals and Activities folders are found by their place, so they stay put.
export const isMovableFolder = (folder: Pick<TreeFolder, "role">) => folder.role === "plain"

export const isSameOrInside = <F extends TreeFolder>(
  folderId: string,
  ancestorId: string,
  byId: ReadonlyMap<string, F>
) => pathTo(folderId, byId).some((folder) => folder.id === ancestorId)

export const canMoveFolder = <F extends TreeFolder>(
  folderId: string,
  targetParentId: string,
  byId: ReadonlyMap<string, F>
) => targetParentId === ROOT_FOLDER_ID || !isSameOrInside(targetParentId, folderId, byId)

// A folder another entity uses belongs to that entity, so it ends the walk.
export const ownerOfFolder = <F extends TreeFolder>(
  folderId: string,
  byId: ReadonlyMap<string, F>
): OwnerKey | null => {
  const path = pathTo(folderId, byId)
  for (let index = path.length - 1; index >= 0; index--) {
    const owner = path[index]!.ownerKey
    if (owner) return owner
  }
  return null
}

export const subtreeFolderIds = <F extends TreeFolder>(
  rootId: string,
  folders: readonly F[],
  options: { stopAtOtherOwners?: boolean } = {}
) => {
  const children = new Map<string, F[]>()
  for (const folder of folders) {
    const siblings = children.get(folder.parentId) ?? []
    siblings.push(folder)
    children.set(folder.parentId, siblings)
  }
  const ids = [rootId]
  for (let index = 0; index < ids.length; index++) {
    for (const child of children.get(ids[index]!) ?? []) {
      if (options.stopAtOtherOwners && child.ownerKey) continue
      ids.push(child.id)
    }
  }
  return ids
}

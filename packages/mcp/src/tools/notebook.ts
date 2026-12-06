import { z } from "zod"
import {
  attachDocument,
  buildTree,
  compareSortKeys,
  contentHeadOf,
  createDocument,
  createDocumentForOwner,
  createFolder,
  detachDocument,
  duplicateDocument,
  ensureDailyNote,
  getDocumentDetails,
  keptFolderInside,
  keyBetween,
  moveDocument,
  moveFolder,
  ownerKeyOf,
  renameDocument,
  renameFolder,
  reorderFolder,
  ROOT_FOLDER_ID,
  setDocumentIcon,
  subtreeFolderIds,
  type DocumentRow,
  type FolderRow,
  type NotebookTreeNode,
  type Owner,
  type OwnerSummary,
} from "@knight-os/data"
import { atomically, type McpServerContext } from "../context"
import { hasContentEdit, readContent, writeContent } from "../content-bridge"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError, scopeForbidden } from "../errors"
import { listItem, paginate, urls } from "../format"
import { assertDailyNotesAllowed, loadNotebookScope, type NotebookScope } from "../policy"
import {
  documentLocation,
  resolveActivity,
  resolveArea,
  resolveCivilDate,
  resolveDocument,
  resolveFolder,
  resolveGoal,
  resolveUtcBound,
} from "../resolvers"
import {
  contentEditShape,
  documentRef,
  MAX_BODY_LENGTH,
  folderRef,
  ownerRefSchema,
  pageShape,
  projectionShape,
} from "../shapes"

const resolveOwner = async (ctx: McpServerContext, input: z.infer<typeof ownerRefSchema>): Promise<Owner> => {
  switch (input.kind) {
    case "area":
      return { kind: "area", id: (await resolveArea(ctx, input.ref)).id }
    case "activity":
      return { kind: "activity", id: (await resolveActivity(ctx, input.ref)).id }
    case "goal":
      return { kind: "goal", id: (await resolveGoal(ctx, input.ref)).id }
  }
}

export const documentOut = (ctx: McpServerContext, document: DocumentRow, notebook: NotebookScope) => ({
  id: document.id,
  title: document.title,
  ...documentLocation(document, notebook),
  icon: document.icon,
  excerpt: document.excerpt || undefined,
  updatedAt: document.updatedAt,
  url: urls.document(ctx, document.id),
})

const assertPlaceable = (notebook: NotebookScope, folderId: string) => {
  if (!notebook.canPlaceIn(folderId)) {
    throw scopeForbidden(
      "That folder is outside this token's scope.",
      "Pass owner (an area or activity in scope) so the document goes in its folder."
    )
  }
}

// Reached only through an attachment: its body can be read and edited, but the document
// belongs to another owner, so it is never renamed, moved, copied or deleted from here.
export const assertNotAttachedOnly = (notebook: NotebookScope, document: Pick<DocumentRow, "folderId">) => {
  if (!notebook.canSeeFolder(document.folderId)) {
    throw scopeForbidden(
      "This document is only attached to something in this token's scope; it lives outside it, so only its body can be edited.",
      "Edit its body if needed, but tell the user to rename, move, copy or delete it in the app."
    )
  }
}

type FolderChange = "rename" | "move" | "reorder" | "delete"

// Renaming, moving or deleting a folder reaches everything under it. A folder an area,
// activity or goal owns may be renamed here, as in the app, but it moves and goes with its
// owner, so moving or deleting it, or a folder holding it, stays in the app.
export const assertFolderChangeable = (notebook: NotebookScope, folderId: string, change: FolderChange) => {
  const folder = notebook.byId.get(folderId)
  if ((folder?.role ?? "plain") !== "plain") {
    throw scopeForbidden(
      "The Areas, Goals and Activities folders are kept by the app and can't be changed.",
      "Tell the user to change it in the app."
    )
  }
  const carriesFolders = change === "move" || change === "delete"
  const verb = change === "move" ? "moved" : "deleted"
  if (carriesFolders && folder?.ownerKey) {
    throw scopeForbidden(
      `That folder belongs to an area, activity or goal, so it can't be ${verb} from here.`,
      "Tell the user to do it in the app."
    )
  }
  if (carriesFolders && keptFolderInside(folderId, notebook.folders)) {
    throw scopeForbidden(
      `That folder holds a folder an area, activity or goal owns, or one the app keeps, so it can't be ${verb} from here.`,
      "Tell the user to do it in the app."
    )
  }
  if (change !== "reorder" && notebook.hasHiddenSubtree(folderId)) {
    throw scopeForbidden(
      "That folder holds items outside this token's scope.",
      "Tell the user to change this folder in the app, or with a token that covers everything in it."
    )
  }
}

const inScopeDocuments = async (ctx: McpServerContext, notebook: NotebookScope) =>
  (await ctx.useCaseContext.repos.documents.list()).filter((document) => notebook.canSeeDocument(document))

type TreeOut = { folder?: string; id: string; title?: string; children?: TreeOut[] }

const treeOut = (
  nodes: NotebookTreeNode<FolderRow, DocumentRow>[],
  depth: number,
  maxDepth: number
): TreeOut[] =>
  nodes.map((node) =>
    node.kind === "document"
      ? { id: node.document.id, title: node.document.title }
      : {
          folder: node.folder.name,
          id: node.folder.id,
          children: depth < maxDepth ? treeOut(node.children, depth + 1, maxDepth) : undefined,
        }
  )

const documentWithContent = async (
  ctx: McpServerContext,
  document: DocumentRow,
  notebook: NotebookScope,
  options: { includeBlockIds?: boolean } = {}
) => {
  const content = await readContent(ctx, { kind: "document", id: document.id }, options)
  return {
    document: documentOut(ctx, document, notebook),
    content: content.markdown,
    contentHead: content.contentHead,
    unsupportedSchema: content.unsupportedSchema || undefined,
  }
}

export const reloadDocument = async (ctx: McpServerContext, id: string) => {
  const document = await ctx.useCaseContext.repos.documents.byId(id)
  if (!document) throw new McpToolError("DOCUMENT_NOT_FOUND", "The document is gone.")
  return document
}

const FOLDER_ACTIONS = ["create", "rename", "move", "reorder"] as const

export const registerNotebookTools = (register: ToolRegistrar) => {
  register({
    name: "get_notebook_tree",
    description:
      "Folders and document titles in reach, from folder down to depth.",
    access: "read",
    domain: "notebook",
    input: {
      folder: folderRef.optional(),
      depth: z.number().int().min(1).max(10).optional().describe("Default 3."),
    },
    run: async (args, ctx) => {
      const notebook = await loadNotebookScope(ctx)
      const documents = (await inScopeDocuments(ctx, notebook)).filter((document) =>
        notebook.canSeeFolder(document.folderId)
      )
      const keep = new Set<string>()
      // A visible folder brings its visible ancestors; Areas and Goals show only to hold one.
      const keepPath = (folderId: string) => {
        let current = notebook.byId.get(folderId)
        while (current && !keep.has(current.id) && notebook.canSeeFolder(current.id)) {
          keep.add(current.id)
          current = notebook.byId.get(current.parentId)
        }
      }
      for (const folder of notebook.folders) {
        if (folder.role === "plain" || folder.role === "area-activities") {
          if (notebook.canSeeFolder(folder.id)) keepPath(folder.id)
        }
      }
      const folders = notebook.folders.filter((folder) => keep.has(folder.id))
      const start = args.folder ? await resolveFolder(ctx, args.folder, notebook) : null
      const inside =
        start && start.id !== ROOT_FOLDER_ID ? new Set(subtreeFolderIds(start.id, folders)) : null
      const scopedFolders = inside
        ? folders
            .filter((folder) => inside.has(folder.id))
            .map((folder) => (folder.id === start!.id ? { ...folder, parentId: ROOT_FOLDER_ID } : folder))
        : folders
      const scopedDocuments = inside
        ? documents.filter((document) => inside.has(document.folderId))
        : documents
      const tree = buildTree(
        inside ? scopedFolders.filter((folder) => folder.id !== start!.id) : scopedFolders,
        scopedDocuments.map((document) =>
          inside && document.folderId === start!.id ? { ...document, folderId: ROOT_FOLDER_ID } : document
        )
      )
      return { root: start?.name ?? "/", tree: treeOut(tree, 1, args.depth ?? 3) }
    },
  })

  register({
    name: "list_documents",
    description:
      "Find documents by query, folder (with subfolders), owner or updatedAfter, newest first.",
    access: "read",
    domain: "notebook",
    input: {
      query: z.string().optional(),
      folder: folderRef.optional(),
      owner: ownerRefSchema.optional(),
      updatedAfter: z.string().optional(),
      ...projectionShape,
      ...pageShape,
    },
    run: async (args, ctx) => {
      const notebook = await loadNotebookScope(ctx)
      let documents = await inScopeDocuments(ctx, notebook)
      if (args.folder) {
        const folder = await resolveFolder(ctx, args.folder, notebook)
        if (folder.id !== ROOT_FOLDER_ID) {
          const ids = new Set(subtreeFolderIds(folder.id, notebook.folders))
          documents = documents.filter((document) => ids.has(document.folderId))
        }
      }
      if (args.owner) {
        const owner = await resolveOwner(ctx, args.owner)
        const ownerKey = ownerKeyOf(owner)
        const folder = await ctx.useCaseContext.repos.folders.byOwner(ownerKey)
        const inFolder = folder
          ? new Set(subtreeFolderIds(folder.id, notebook.folders, { stopAtOtherOwners: true }))
          : new Set<string>()
        const attached = new Set(
          (await ctx.useCaseContext.repos.attachments.forOwner(ownerKey)).map((row) => row.documentId)
        )
        documents = documents.filter(
          (document) => inFolder.has(document.folderId) || attached.has(document.id)
        )
      }
      if (args.updatedAfter) {
        const after = resolveUtcBound(ctx, args.updatedAfter)
        documents = documents.filter((document) => document.updatedAt >= after)
      }
      const query = args.query?.trim().toLowerCase()
      if (query) {
        documents = documents.filter(
          (document) =>
            document.title.toLowerCase().includes(query) || document.excerpt.toLowerCase().includes(query)
        )
      }
      const sorted = documents.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const page = paginate(sorted, args)
      return {
        ...page,
        items: page.items.map((document) => listItem(documentOut(ctx, document, notebook), args.fields, ["url"])),
      }
    },
  })

  register({
    name: "get_document",
    description:
      "A document's body with contentHead (includeBlockIds for block patches), owner, attachments, backlinks.",
    access: "read",
    domain: "notebook",
    input: { document: documentRef, includeBlockIds: z.boolean().optional() },
    run: async (args, ctx) => {
      const notebook = await loadNotebookScope(ctx)
      const document = await resolveDocument(ctx, args.document, notebook)
      const [body, details] = await Promise.all([
        documentWithContent(ctx, document, notebook, { includeBlockIds: args.includeBlockIds }),
        getDocumentDetails(ctx.useCaseContext, { documentId: document.id }),
      ])
      const ownerOut = (owner: OwnerSummary) =>
        notebook.isOwnerAllowed(owner.ownerKey)
          ? { kind: owner.kind, id: owner.id, title: owner.title }
          : null
      const backlinks = []
      for (const source of details?.mentionedIn ?? []) {
        if (source.kind === "document") {
          if (notebook.canSeeDocument(source.document)) {
            backlinks.push({ kind: "document", id: source.document.id, title: source.document.title })
          }
        } else if (notebook.isOwnerAllowed(source.owner.ownerKey)) {
          backlinks.push({ kind: source.owner.kind, id: source.owner.id, title: source.owner.title })
        }
      }
      const attachedTo = (details?.attachedTo ?? []).map(ownerOut).filter((owner) => owner !== null)
      return {
        ...body,
        belongsTo: details?.belongsTo ? ownerOut(details.belongsTo) : null,
        attachedTo: attachedTo.length > 0 ? attachedTo : undefined,
        backlinks: backlinks.length > 0 ? backlinks : undefined,
      }
    },
  })

  register({
    name: "save_document",
    description:
      "Create (omit document) or update a document: title, folder (moves it), owner (create in and attach to an area, activity or goal), icon, body via content or patch[].",
    access: "write",
    domain: "notebook",
    input: {
      document: documentRef.optional(),
      title: z.string().optional(),
      folder: folderRef.optional(),
      owner: ownerRefSchema.optional(),
      icon: z.string().nullable().optional(),
      ...contentEditShape,
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        const notebook = await loadNotebookScope(tctx)
        const owner = args.owner ? await resolveOwner(tctx, args.owner) : null
        const folder = args.folder ? await resolveFolder(tctx, args.folder, notebook) : null
        let id: string
        let moved: Awaited<ReturnType<typeof moveDocument>> = null
        if (args.document) {
          const document = await resolveDocument(tctx, args.document, notebook)
          id = document.id
          const moving = folder !== null && folder.id !== document.folderId
          if (moving || args.title !== undefined || args.icon !== undefined) assertNotAttachedOnly(notebook, document)
          if (moving) assertPlaceable(notebook, folder.id)
          if (args.title !== undefined) await renameDocument(uc, { id, title: args.title })
          if (moving) moved = await moveDocument(uc, { documentId: id, folderId: folder.id })
        } else if (owner && !folder) {
          id = (await createDocumentForOwner(uc, { owner })).id
          if (args.title) await renameDocument(uc, { id, title: args.title })
        } else {
          const folderId = folder?.id ?? ROOT_FOLDER_ID
          assertPlaceable(notebook, folderId)
          id = (await createDocument(uc, { folderId, title: args.title })).id
        }
        if (owner) await attachDocument(uc, { documentId: id, ownerKey: ownerKeyOf(owner) })
        if (args.icon !== undefined) await setDocumentIcon(uc, { id, icon: args.icon })
        const content = hasContentEdit(args)
          ? await writeContent(tctx, { kind: "document", id }, args)
          : null
        const saved = await reloadDocument(tctx, id)
        return {
          document: documentOut(tctx, saved, await loadNotebookScope(tctx)),
          contentHead: content?.contentHead ?? (await contentHeadOf(uc.repos, { kind: "document", id })),
          movedTo: moved?.targetLabel,
          keptAttachedTo:
            moved?.move.attachedOwner && notebook.isOwnerAllowed(moved.move.attachedOwner)
              ? moved.attachedLabel
              : undefined,
        }
      }),
  })

  register({
    name: "get_or_create_daily_note",
    description:
      "The daily note for a date, created if missing; append adds Markdown at the end, patch[] edits it. Returns the body.",
    access: "write",
    domain: "notebook",
    available: (ctx) => ctx.scope.includeDailyNotes,
    input: {
      date: z.string().optional(),
      append: z.string().max(MAX_BODY_LENGTH).optional(),
      patch: contentEditShape.patch,
      expectedHead: contentEditShape.expectedHead,
      allowDeletingRichBlocks: contentEditShape.allowDeletingRichBlocks,
    },
    run: async (args, ctx) => {
      assertDailyNotesAllowed(ctx.scope)
      const date = resolveCivilDate(ctx, args.date ?? "today")
      const format = await ctx.getDailyNoteFormat()
      return atomically(ctx, async (tctx) => {
        const note = await ensureDailyNote(tctx.useCaseContext, { date, format })
        const notebook = await loadNotebookScope(tctx)
        if (!notebook.canSeeDocument(note)) {
          throw scopeForbidden("That daily note is outside this token's scope.")
        }
        const patch = [...(args.patch ?? []), ...(args.append ? [{ op: "append" as const, text: args.append }] : [])]
        if (patch.length > 0) {
          await writeContent(
            tctx,
            { kind: "document", id: note.id },
            { patch, expectedHead: args.expectedHead, allowDeletingRichBlocks: args.allowDeletingRichBlocks }
          )
        }
        return { date, ...(await documentWithContent(tctx, await reloadDocument(tctx, note.id), notebook)) }
      })
    },
  })

  register({
    name: "duplicate_document",
    description:
      "Copy a document, body and mentions included.",
    access: "write",
    domain: "notebook",
    input: { document: documentRef, title: z.string().optional() },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const notebook = await loadNotebookScope(tctx)
        const document = await resolveDocument(tctx, args.document, notebook)
        assertNotAttachedOnly(notebook, document)
        const copy = await duplicateDocument(tctx.useCaseContext, { id: document.id })
        if (!copy) throw new McpToolError("DOCUMENT_NOT_FOUND", "The document is gone.")
        if (args.title !== undefined) await renameDocument(tctx.useCaseContext, { id: copy.id, title: args.title })
        return { document: documentOut(tctx, await reloadDocument(tctx, copy.id), notebook) }
      }),
  })

  register({
    name: "manage_folder",
    description:
      "Notebook folders: create (name, parent), rename (name), move (parent), reorder (after/before a sibling). Delete via trash_item.",
    access: "write",
    domain: "notebook",
    input: {
      action: z.enum(FOLDER_ACTIONS),
      folder: folderRef.optional(),
      name: z.string().optional(),
      parent: folderRef.optional(),
      after: folderRef.optional(),
      before: folderRef.optional(),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        const notebook = await loadNotebookScope(tctx)
        const out = (folder: FolderRow | null) =>
          folder ? { id: folder.id, name: folder.name, parentId: folder.parentId } : null
        const needFolder = async (change: FolderChange) => {
          if (!args.folder) throw new McpToolError("INVALID_ARGUMENTS", `${args.action} needs folder.`)
          const folder = await resolveFolder(tctx, args.folder, notebook)
          if (folder.id === ROOT_FOLDER_ID) {
            throw new McpToolError("INVALID_REQUEST", "The top of the notebook can't be changed.")
          }
          assertFolderChangeable(notebook, folder.id, change)
          return folder
        }
        switch (args.action) {
          case "create": {
            const parent = args.parent ? await resolveFolder(tctx, args.parent, notebook) : { id: ROOT_FOLDER_ID }
            assertPlaceable(notebook, parent.id)
            return { folder: out(await createFolder(uc, { parentId: parent.id, name: args.name ?? "" })) }
          }
          case "rename": {
            const folder = await needFolder("rename")
            if (!args.name?.trim()) throw new McpToolError("INVALID_ARGUMENTS", "rename needs name.")
            return { folder: out(await renameFolder(uc, { id: folder.id, name: args.name })) }
          }
          case "move": {
            const folder = await needFolder("move")
            if (!args.parent) throw new McpToolError("INVALID_ARGUMENTS", "move needs parent.")
            const parent = await resolveFolder(tctx, args.parent, notebook)
            assertPlaceable(notebook, parent.id)
            const moved = await moveFolder(uc, { folderId: folder.id, parentId: parent.id })
            return { folder: out(await uc.repos.folders.byId(folder.id)), movedTo: moved?.targetLabel }
          }
          case "reorder": {
            const folder = await needFolder("reorder")
            const row = await uc.repos.folders.byId(folder.id)
            if (!row) throw new McpToolError("FOLDER_NOT_FOUND", "The folder is gone.")
            const siblings = (await uc.repos.folders.children(row.parentId))
              .filter((each) => each.id !== row.id)
              .sort((a, b) => compareSortKeys(a.sortKey, b.sortKey))
            const anchorRef = args.after ?? args.before
            if (!anchorRef) throw new McpToolError("INVALID_ARGUMENTS", "reorder needs after or before.")
            const anchor = await resolveFolder(tctx, anchorRef, notebook)
            const index = siblings.findIndex((each) => each.id === anchor.id)
            if (index === -1) throw new McpToolError("INVALID_REQUEST", "after/before must be a sibling folder.")
            const sortKey = args.after
              ? keyBetween(siblings[index]!.sortKey, siblings[index + 1]?.sortKey ?? null)
              : keyBetween(siblings[index - 1]?.sortKey ?? null, siblings[index]!.sortKey)
            return { folder: out(await reorderFolder(uc, { id: row.id, sortKey })) }
          }
        }
      }),
  })

  register({
    name: "link_document",
    description:
      "Attach a document to, or detach it from, an area, activity or goal without moving it.",
    access: "write",
    domain: "notebook",
    idempotent: true,
    input: { action: z.enum(["attach", "detach"]), document: documentRef, owner: ownerRefSchema },
    run: async (args, ctx) => {
      const document = await resolveDocument(ctx, args.document)
      const owner = await resolveOwner(ctx, args.owner)
      const ownerKey = ownerKeyOf(owner)
      if (args.action === "attach") {
        await attachDocument(ctx.useCaseContext, { documentId: document.id, ownerKey })
      } else {
        await detachDocument(ctx.useCaseContext, { documentId: document.id, ownerKey })
      }
      return { document: document.id, [args.action === "attach" ? "attachedTo" : "detachedFrom"]: ownerKey }
    },
  })
}

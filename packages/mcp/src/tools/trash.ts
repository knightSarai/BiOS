import { z } from "zod"
import { now, parseUtc, utcPlusSeconds } from "@knight-os/core/datetime"
import {
  activityKey,
  canonicalJson,
  deleteActivity,
  deleteActivityField,
  deleteActivityType,
  deleteArea,
  deleteDocument,
  deleteFolder,
  deleteGoal,
  hydrateActivity,
  planActivityFieldDeletion,
  planActivityTypeDeletion,
  planAreaDeletion,
  restoreActivity,
  restoreDocument,
  restoreFolder,
  restoreGoal,
  ROOT_FOLDER_ID,
  type ActivityFieldDeletionPlan,
  type ActivityTypeDeletionPlan,
  type AreaDeletionPlan,
  type FolderRow,
  TypeHasSubtypesError,
} from "@knight-os/data"
import { atomically, type McpServerContext } from "../context"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError, scopeForbidden } from "../errors"
import { activitySummary, loadDirectory } from "../format"
import {
  assertActivityTreeInScope,
  assertAllAreas,
  assertCanManageSchema,
  assertGoalsAllowed,
  assertTreeInScope,
  isAllAreas,
  loadNotebookScope,
  type NotebookScope,
} from "../policy"
import {
  loadSchemaLookups,
  resolveActivity,
  resolveActivityField,
  resolveActivityType,
  resolveArea,
  resolveDeletedActivity,
  resolveDocument,
  resolveFolder,
  resolveGoal,
} from "../resolvers"
import { confirmShape, ref } from "../shapes"
import { assertFolderChangeable, assertNotAttachedOnly, documentOut, reloadDocument } from "./notebook"
import { goalOut } from "./workspace"

const TRASH_KINDS = ["activity", "goal", "document", "folder"] as const

type TrashKind = (typeof TRASH_KINDS)[number]

const notInBin = (kind: TrashKind) =>
  new McpToolError(`${kind.toUpperCase()}_NOT_FOUND`, `No deleted ${kind} has that id.`, {
    nextStep: "Pass the id returned when it was deleted.",
  })

const trash = async (ctx: McpServerContext, kind: TrashKind, itemRef: string) => {
  const uc = ctx.useCaseContext
  switch (kind) {
    case "activity": {
      const activity = await resolveActivity(ctx, itemRef)
      await assertTreeInScope(ctx, activity.id)
      await deleteActivity(uc, { id: activity.id })
      return { deleted: activity.id, title: activity.title }
    }
    case "goal": {
      const goal = await resolveGoal(ctx, itemRef)
      await deleteGoal(uc, { id: goal.id })
      return { deleted: goal.id, title: goal.title }
    }
    case "document": {
      const notebook = await loadNotebookScope(ctx)
      const document = await resolveDocument(ctx, itemRef, notebook)
      assertNotAttachedOnly(notebook, document)
      await deleteDocument(uc, { id: document.id })
      return { deleted: document.id, title: document.title }
    }
    case "folder": {
      const notebook = await loadNotebookScope(ctx)
      const folder = await resolveFolder(ctx, itemRef, notebook)
      if (folder.id === ROOT_FOLDER_ID) {
        throw new McpToolError("INVALID_REQUEST", "The top of the notebook can't be deleted.")
      }
      assertFolderChangeable(notebook, folder.id, "delete")
      await deleteFolder(uc, { id: folder.id })
      return { deleted: folder.id, title: folder.name }
    }
  }
}

// Folders and documents under a deleted folder aren't in the live indexes, so the deleted
// subtree is walked as stored and judged as if it were back.
const deletedSubtreeHidden = async (ctx: McpServerContext, notebook: NotebookScope, root: FolderRow) => {
  if (isAllAreas(ctx.scope)) return false
  const { repos } = ctx.useCaseContext
  const collected = new Map([[root.id, root]])
  const queue = [root]
  for (let index = 0; index < queue.length; index++) {
    for (const child of await repos.folders.directChildrenIncludingDeleted(queue[index]!.id)) {
      if (collected.has(child.id)) continue
      collected.set(child.id, child)
      queue.push(child)
    }
  }
  const byId = new Map([...notebook.byId, ...collected])
  for (const folder of queue) {
    if (folder.role !== "plain" || !notebook.canSeeWith([], folder.id, byId)) return true
    for (const document of await repos.documents.directInFolderIncludingDeleted(folder.id)) {
      const attached = (await repos.attachments.forDocumentIncludingDeleted(document.id)).map((row) => row.ownerKey)
      if (!notebook.canSeeWith(attached, folder.id, byId)) return true
    }
  }
  return false
}

const untrash = async (ctx: McpServerContext, kind: TrashKind, id: string) => {
  const uc = ctx.useCaseContext
  switch (kind) {
    case "activity": {
      await resolveDeletedActivity(ctx, id)
      if (!(await restoreActivity(uc, { id }))) throw notInBin(kind)
      // Checked once it's back: the restore revives the whole subtree and may rejoin a live
      // parent's tree, and a refusal here rolls all of it back.
      await assertActivityTreeInScope(ctx, id)
      const row = await hydrateActivity(uc.repos, await uc.repos.activities.byId(id))
      if (!row) throw notInBin(kind)
      const directory = await loadDirectory(ctx, await loadSchemaLookups(ctx))
      return { restored: true, activity: activitySummary(ctx, directory, row) }
    }
    case "goal": {
      assertGoalsAllowed(ctx.scope)
      if (!(await restoreGoal(uc, { id }))) throw notInBin(kind)
      const goal = await uc.repos.goals.byId(id)
      return { restored: true, goal: goal ? goalOut(ctx, goal) : null }
    }
    case "document": {
      const deleted = await uc.repos.documents.byIdIncludingDeleted(id)
      if (!deleted) throw notInBin(kind)
      const notebook = await loadNotebookScope(ctx)
      const attached = (await uc.repos.attachments.forDocumentIncludingDeleted(id)).map((row) => row.ownerKey)
      if (!notebook.canSeeWith(attached, deleted.folderId) || !notebook.canSeeFolder(deleted.folderId)) {
        throw notInBin(kind)
      }
      if (!(await restoreDocument(uc, { id }))) throw notInBin(kind)
      return { restored: true, document: documentOut(ctx, await reloadDocument(ctx, id), notebook) }
    }
    case "folder": {
      const deleted = await uc.repos.folders.byIdIncludingDeleted(id)
      if (!deleted) throw notInBin(kind)
      const notebook = await loadNotebookScope(ctx)
      if (deleted.ownerKey !== null && !notebook.isOwnerAllowed(deleted.ownerKey)) throw notInBin(kind)
      // An entity's own folder goes back inside the system folder the app keeps it in.
      const parentFits =
        notebook.canPlaceIn(deleted.parentId) ||
        (deleted.ownerKey !== null && notebook.canSeeFolder(deleted.parentId))
      if (!parentFits) throw notInBin(kind)
      if (deleted.role !== "plain") {
        throw scopeForbidden("Areas, Goals and Activities folders come back in the app.")
      }
      if (await deletedSubtreeHidden(ctx, notebook, deleted)) {
        throw scopeForbidden(
          "That folder holds items outside this token's scope.",
          "Tell the user to restore it in the app."
        )
      }
      if (!(await restoreFolder(uc, { id }))) throw notInBin(kind)
      const folder = await uc.repos.folders.byId(id)
      return {
        restored: true,
        folder: folder && { id: folder.id, name: folder.name, parentId: folder.parentId },
      }
    }
  }
}

const PERMANENT_KINDS = ["area", "activity_type", "activity_field"] as const

type PermanentKind = (typeof PERMANENT_KINDS)[number]

type DeleteInput = {
  kind: PermanentKind
  ref: string
  intoArea?: string
  confirm?: boolean
  confirmationToken?: string
}

const CONFIRMATION_TTL_SECONDS = 300

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const CONFIRMATION_KEY_INFO = encoder.encode("bios-mcp/delete-confirmation")

// Derived for this one purpose, so a token signed here can never pass as anything the
// server signs with the same secret.
const confirmationKey = async (ctx: McpServerContext) => {
  if (!ctx.confirmationSecret) {
    throw new McpToolError(
      "CONFIRMATION_UNAVAILABLE",
      "Permanent deletes can't be confirmed here: the server has no signing secret.",
      { nextStep: "Tell the user to delete it in the app." }
    )
  }
  const material = await crypto.subtle.importKey("raw", encoder.encode(ctx.confirmationSecret), "HKDF", false, [
    "deriveKey",
  ])
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: CONFIRMATION_KEY_INFO },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  )
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

const fromHex = (hex: string) => {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))
}

type Plan = AreaDeletionPlan | ActivityTypeDeletionPlan | ActivityFieldDeletionPlan

// What a confirmation is for: the same caller, applying the same plan the user was told
// about. Any change to what the delete would do voids the token, and the caller is asked again.
type ConfirmationClaims = {
  actor: string
  workspaceId: string
  kind: PermanentKind
  targetId: string
  target: Record<string, unknown>
  intoAreaId: string | null
  impact: Record<string, unknown>
  plan: Plan
}

const claimsBytes = (claims: ConfirmationClaims, expiresAt: string) =>
  encoder.encode(canonicalJson({ ...claims, expiresAt }))

const issueConfirmationToken = async (key: CryptoKey, claims: ConfirmationClaims) => {
  const expiresAt = utcPlusSeconds(CONFIRMATION_TTL_SECONDS)
  const signature = await crypto.subtle.sign("HMAC", key, claimsBytes(claims, expiresAt))
  return `${toHex(encoder.encode(expiresAt))}.${toHex(new Uint8Array(signature))}`
}

const isConfirmationTokenValid = async (
  key: CryptoKey,
  token: string | undefined,
  claims: ConfirmationClaims
) => {
  if (!token) return false
  const [encodedExpiry, encodedSignature, ...rest] = token.split(".")
  const expiry = fromHex(encodedExpiry ?? "")
  const signature = fromHex(encodedSignature ?? "")
  if (!expiry || !signature || rest.length > 0) return false
  const expiresAt = decoder.decode(expiry)
  try {
    if (parseUtc(expiresAt) <= parseUtc(now())) return false
  } catch {
    return false
  }
  return crypto.subtle.verify("HMAC", key, signature, claimsBytes(claims, expiresAt))
}

type PendingDeletion = {
  what: string
  consequence: string
  targetId: string
  target: Record<string, unknown>
  intoAreaId: string | null
  impact: Record<string, unknown>
  plan: Plan
  run: () => Promise<Record<string, unknown>>
}

const gone = (code: string, what: string) => new McpToolError(code, `${what} no longer exists.`)

const assertCanDeleteSchema = (ctx: McpServerContext) => {
  if (!isAllAreas(ctx.scope)) {
    throw scopeForbidden(
      "Deleting activity types and fields for good needs a token that covers all areas.",
      "Tell the user to delete it in the app or with an all-areas token."
    )
  }
  assertCanManageSchema(ctx.scope)
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const listed = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "")

const planDeletion = async (ctx: McpServerContext, input: DeleteInput): Promise<PendingDeletion> => {
  const uc = ctx.useCaseContext
  switch (input.kind) {
    case "area": {
      assertAllAreas(ctx.scope)
      if (!input.intoArea) {
        throw new McpToolError("INVALID_ARGUMENTS", "Deleting an area needs intoArea.", {
          nextStep: "Ask the user which area its activities and documents should move into.",
        })
      }
      const [area, into] = await Promise.all([resolveArea(ctx, input.ref), resolveArea(ctx, input.intoArea)])
      const plan = await planAreaDeletion(uc, { id: area.id, intoAreaId: into.id })
      const own = new Set(plan.documents.map((row) => row.id))
      const activities = plan.activities.length
      const documents = plan.documents.length
      const staying = plan.documents.filter((row) => row.stays).length
      const attached = plan.detached.filter((row) => row.live)
      const ownAttached = attached.filter((row) => own.has(row.documentId)).length
      const binnedLinks = plan.detached.length - attached.length
      const areaFolder = plan.areaFolder ? (plan.areaFolder.followsOwner ? "follows" : "stays") : "none"
      const stayingReason = areaFolder === "stays" ? `${area.name}'s folder was renamed or moved, so ` : ""
      const trashed = plan.folderChanges
        .filter((row) => row.change === "trash")
        .map((row) => (row.id === plan.areaFolder?.id ? `the "${row.name}" folder` : `${area.name}'s ${row.name} folder`))
      const renumbered = plan.activities.map(
        (row) => `${activityKey(area.key, row.fromNumber)} becomes ${activityKey(into.key, row.toNumber)}`
      )
      const firstNumber = plan.activities[0]?.toNumber ?? 0
      const lastNumber = plan.activities.at(-1)?.toNumber ?? 0
      const revived = plan.folderSteps.flatMap((step) => {
        if (step.operation !== "revive") return []
        const label =
          step.role === "area-activities" ? `${into.name}'s ${step.binnedName} folder` : `the "${step.binnedName}" folder`
        const renamed = step.binnedName === step.name ? "" : ` as "${step.name}"`
        const marks = step.markedFolderIds.length + step.markedDocumentIds.length > 0 ? " (its other contents stay binned)" : ""
        return [`${label} will come back from the bin${renamed}${marks}`]
      })
      const consequences = [
        `${count(activities, "activity", "activities")} and ${count(documents - staying, "document", "documents")} will move to ${into.name}`,
        ...(staying > 0
          ? [
              `${stayingReason}${count(staying, "document", "documents")} in it ${staying === 1 ? "stays where it is and no longer belongs" : "stay where they are and no longer belong"} to ${area.name}`,
            ]
          : []),
        ...(renumbered.length > 0
          ? [
              `${renumbered.length === 1 ? "the moved activity gets a new reference" : "moved activities get new references"} (${
                renumbered.length <= 3
                  ? listed(renumbered)
                  : `${activityKey(into.key, firstNumber)} to ${activityKey(into.key, lastNumber)}`
              })`,
            ]
          : []),
        ...(trashed.length > 0 ? [`${listed(trashed)} will go to the bin`] : []),
        `${count(attached.length, "attached note", "attached notes")}${ownAttached > 0 ? ` (${ownAttached} in its own folders)` : ""} will lose the link to ${area.name}`,
        ...(binnedLinks > 0
          ? [`${count(binnedLinks, "link", "links")} to binned notes will be removed and won't come back if they're restored`]
          : []),
        ...revived,
      ]
      return {
        what: area.name,
        consequence: `${consequences.join("; ")}.`,
        targetId: area.id,
        target: { name: area.name },
        intoAreaId: into.id,
        impact: {
          activities,
          folders: plan.folderChanges.length + plan.carriedFolders.length,
          areaFolder,
          documents,
          documentsStaying: staying,
          attachedDocuments: attached.length,
          binnedLinks,
          revivedFolders: revived.length,
          into: into.name,
        },
        plan,
        run: async () => {
          const result = await deleteArea(uc, { id: area.id, intoAreaId: into.id, expectedPlan: plan })
          return { deleted: area.id, name: area.name, movedActivities: result.moved, into: result.into.name }
        },
      }
    }
    case "activity_type": {
      assertCanDeleteSchema(ctx)
      const lookups = await loadSchemaLookups(ctx)
      const type = await resolveActivityType(ctx, input.ref, lookups)
      const plan = await planActivityTypeDeletion(uc, { id: type.id })
      if (!plan) throw gone("ACTIVITY_TYPE_NOT_FOUND", `The ${type.name} type`)
      if (plan.subtypeIds.length > 0) throw new TypeHasSubtypesError(type.name)
      const activityCount = plan.untyped.filter((row) => row.live).length
      const binnedActivities = plan.untyped.length - activityCount
      const binned = count(binnedActivities, "binned activity", "binned activities")
      const consequence =
        activityCount > 0
          ? `${activityCount} ${activityCount === 1 ? "activity uses" : "activities use"} ${type.name} and will become untyped${
              binnedActivities > 0 ? `, plus ${binned} that will come back untyped if restored` : ""
            }.`
          : binnedActivities > 0
            ? `${binned} ${binnedActivities === 1 ? "uses" : "use"} ${type.name} and will come back untyped if restored.`
            : `No activities use ${type.name}.`
      return {
        what: `the ${type.name} type`,
        consequence,
        targetId: type.id,
        target: { name: type.name },
        intoAreaId: null,
        impact: { activityCount, binnedActivities, subtypes: plan.subtypeIds.length },
        plan,
        run: async () => {
          await deleteActivityType(uc, { id: type.id, expectedPlan: plan })
          return { deleted: type.id, name: type.name }
        },
      }
    }
    case "activity_field": {
      assertCanDeleteSchema(ctx)
      const field = await resolveActivityField(ctx, input.ref)
      const plan = await planActivityFieldDeletion(uc, { fieldId: field.id })
      if (!plan) throw gone("ACTIVITY_FIELD_NOT_FOUND", `The ${field.name} field`)
      const valueCount = plan.values.filter((row) => row.live).length
      const binnedValues = plan.values.length - valueCount
      const types = plan.unlinkedTypes.filter((row) => row.live).length
      const binned = count(binnedValues, "value", "values")
      const consequences = [
        ...(types > 0 ? [`${field.name} will be removed from ${count(types, "type", "types")}`] : []),
        valueCount > 0
          ? `${count(valueCount, `stored ${field.name} value`, `stored ${field.name} values`)} will be lost${
              binnedValues > 0 ? `, plus ${binned} on binned activities` : ""
            }`
          : binnedValues > 0
            ? `${binned} on binned activities will be lost`
            : `no ${field.name} values are stored`,
      ]
      return {
        what: `the ${field.name} field`,
        consequence: `${consequences.join("; ")}.`,
        targetId: field.id,
        target: { name: field.name, kind: field.kind, options: field.options },
        intoAreaId: null,
        impact: { valueCount, binnedValues, types },
        plan,
        run: async () => {
          await deleteActivityField(uc, { fieldId: field.id, expectedPlan: plan })
          return { deleted: field.id, name: field.name }
        },
      }
    }
  }
}

// The preview and the delete read the same state in one transaction, so the token is checked
// against exactly what would be deleted.
const deletePermanently = (ctx: McpServerContext, input: DeleteInput) =>
  atomically(ctx, async (tctx) => {
    const plan = await planDeletion(tctx, input)
    const claims: ConfirmationClaims = {
      actor: tctx.keyId ?? tctx.user.id,
      workspaceId: tctx.workspace.id,
      kind: input.kind,
      targetId: plan.targetId,
      target: plan.target,
      intoAreaId: plan.intoAreaId,
      impact: plan.impact,
      plan: plan.plan,
    }
    const key = await confirmationKey(tctx)
    if (input.confirm && (await isConfirmationTokenValid(key, input.confirmationToken, claims))) return plan.run()
    const stale = input.confirm === true
    const confirmationToken = await issueConfirmationToken(key, claims)
    throw new McpToolError(
      "CONFIRMATION_REQUIRED",
      stale
        ? `Deleting ${plan.what} can't be undone, and this confirmation is missing, expired or out of date.`
        : `Deleting ${plan.what} can't be undone.`,
      {
        nextStep: `Tell the user: ${plan.consequence} Call again with confirm: true and this confirmationToken only if they agree; it lasts 5 minutes.`,
        details: { impact: plan.impact, confirmationToken },
      }
    )
  })

export const registerTrashTools = (register: ToolRegistrar) => {
  register({
    name: "delete_permanently",
    description:
      "Permanently delete an area (activities and documents move to intoArea), activity type (activities become untyped) or custom field and its values. The first call returns the impact and a confirmationToken; once the user agrees, call again with confirm: true and that token.",
    access: "destructive",
    domain: "trash",
    available: (ctx) => isAllAreas(ctx.scope),
    input: {
      kind: z.enum(PERMANENT_KINDS),
      ref,
      intoArea: ref.optional(),
      ...confirmShape,
    },
    run: (args, ctx) => deletePermanently(ctx, args),
  })

  register({
    name: "trash_item",
    description:
      "Bin an activity (with sub-activities), goal, document or folder, or restore one by id.",
    access: "write",
    domain: "trash",
    input: {
      kind: z.enum(TRASH_KINDS),
      ref: ref.describe("restore: the deleted id."),
      action: z.enum(["delete", "restore"]),
    },
    run: async (args, ctx) =>
      atomically(ctx, async (tctx) =>
        args.action === "delete"
          ? { ...(await trash(tctx, args.kind, args.ref)), kind: args.kind, undo: "trash_item restore" }
          : untrash(tctx, args.kind, args.ref.trim())
      ),
  })
}

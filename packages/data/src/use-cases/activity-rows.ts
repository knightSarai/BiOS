import { addSeconds, isCivilDate, now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"
import {
  isNewerSchemaVersion,
  replaceTitleInDoc,
  SCHEMA_VERSION,
  stampSchemaVersion,
} from "@knight-os/editor-core"
import * as Y from "yjs"
import {
  base64ToBytes,
  decodeValidUpdateV2,
  deriveContentFromUpdates,
  rejectUnsafeLinks,
} from "../content"
import { activityKey } from "../domain/areas"
import { byFieldName, parseFieldValues } from "../domain/fields"
import { isOpenStatus, type ActivityStatus } from "../domain/status"
import { parseTimerConfig, type TimerConfig } from "../domain/timer"
import type { NewActivityFieldValue, NewActivityRow, Repos } from "../repositories"
import type {
  ActivityOrigin,
  ActivityRecord,
  GeneratedKind,
} from "../schema/activities"
import type { ActivityFieldRow } from "../schema/activity-types"
import type { ContentOwner } from "../schema/content-updates"
import { uuidV7 } from "../schema/helpers"
import {
  appendOwnerContent,
  contentHeadOf,
  replaceFileRefs,
  seedOwnerContent,
} from "./content"
import { IdTakenError } from "./errors"
import { resolveFieldsOfType } from "./type-field-support"

export class InvalidParentError extends BadRequestError {}

export type NewActivity = {
  id?: string
  areaId: string
  goalId?: string | null
  parentId?: string | null
  typeId?: string | null
  fields?: Record<string, unknown>
  dueDate?: string | null
  title: string
  notes?: string
  // A whole body written before the activity existed, as a base64 Yjs V2 update.
  content?: string
  status: ActivityStatus
  origin?: ActivityOrigin | null
  timer?: TimerConfig | null
  generated?: GeneratedKind | null
  series?: boolean
}

export type CreatedActivity = { id: string; key: string }

export type WriteContent = (repos: Repos, owner: ContentOwner, activity: NewActivity) => Promise<unknown>

export const ownerOf = (id: string): ContentOwner => ({ kind: "activity", id })

export const missingParent = () => new InvalidParentError("That parent activity doesn't exist.")

export const requireDueDate = (dueDate: string | null) => {
  if (dueDate !== null && !isCivilDate(dueDate)) {
    throw new BadRequestError("A due date is a YYYY-MM-DD date.")
  }
  return dueDate
}

export const requireGoal = async (repos: Repos, goalId: string | null) => {
  if (goalId !== null && !(await repos.goals.byId(goalId))) {
    throw new NotFoundError("That goal doesn't exist.")
  }
  return goalId
}

export const typeFieldsOf = async (repos: Repos, typeId: string | null) => {
  if (typeId === null) return []
  if (!(await repos.activityTypes.byId(typeId))) {
    throw new NotFoundError("The type for this activity does not exist.")
  }
  return resolveFieldsOfType(repos, typeId)
}

// The type's fields, then the other fields among `ids` that still exist, by name.
const withHeldFields = async (
  repos: Repos,
  typeFields: ActivityFieldRow[],
  ids: readonly string[]
) => {
  const onType = new Set(typeFields.map((field) => field.id))
  const held = await repos.activityFields.byIds(ids.filter((id) => !onType.has(id)))
  return [...typeFields, ...held.sort(byFieldName)]
}

export const valueFieldsOf = async (repos: Repos, typeId: string | null, ids: readonly string[]) =>
  withHeldFields(repos, await typeFieldsOf(repos, typeId), ids)

export const descendantsOf = async (repos: Repos, id: string) => {
  const found = new Map<string, ActivityRecord>()
  let frontier = [id]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const parentId of frontier) {
      for (const child of await repos.activities.children(parentId)) {
        if (found.has(child.id) || child.id === id) continue
        found.set(child.id, child)
        next.push(child.id)
      }
    }
    frontier = next
  }
  return [...found.values()]
}

// One drafted body can seed several activities (a series' steps), so each copy carries its
// own activity's title rather than whatever the draft's title paragraph held.
const draftedContentUpdate = (content: string, title: string) => {
  const bytes = base64ToBytes(content)
  rejectUnsafeLinks(decodeValidUpdateV2(bytes))
  const ydoc = new Y.Doc()
  try {
    Y.applyUpdateV2(ydoc, bytes)
    // Rewriting the title of a newer body would drop the parts this version doesn't know.
    if (isNewerSchemaVersion(ydoc, SCHEMA_VERSION)) {
      throw new ConflictError(
        "This body was written in a newer version of the app and can't be saved here."
      )
    }
    replaceTitleInDoc(ydoc, title)
    stampSchemaVersion(ydoc, SCHEMA_VERSION)
    return Y.encodeStateAsUpdateV2(ydoc)
  } finally {
    ydoc.destroy()
  }
}

const seedDraftedContent = async (
  repos: Repos,
  owner: ContentOwner,
  content: string,
  title: string
) => {
  const update = draftedContentUpdate(content, title)
  await appendOwnerContent(repos, owner, update)
  const { derived } = deriveContentFromUpdates([update])
  if (derived === null) return
  const sourceKey = `activity:${owner.id}` as const
  await repos.mentions.replaceForSource(sourceKey, derived.mentions)
  await replaceFileRefs(repos, sourceKey, derived)
}

export const seedContent: WriteContent = (repos, owner, activity) =>
  activity.content === undefined
    ? seedOwnerContent(repos, owner, activity.title, activity.notes)
    : seedDraftedContent(repos, owner, activity.content, activity.title)

export const insertActivities = async (
  repos: Repos,
  activities: readonly NewActivity[],
  writeContent: WriteContent = seedContent
) => {
  // A millisecond apart, so lists sorted by creation keep the batch's order.
  const batchStart = parseUtc(now())
  const nextNumbers = new Map<string, number>()
  const batchIds = new Set<string>()
  const rows: NewActivityRow[] = []
  const values: NewActivityFieldValue[] = []
  const created: CreatedActivity[] = []

  for (const [index, activity] of activities.entries()) {
    const id = activity.id ?? uuidV7()
    if (batchIds.has(id) || (await repos.activities.existsIncludingDeleted(id))) {
      throw new IdTakenError(id)
    }
    const area = await repos.areas.byId(activity.areaId)
    if (!area) throw new NotFoundError("The area for this activity does not exist.")
    const parentId = activity.parentId ?? null
    if (parentId !== null && !batchIds.has(parentId) && !(await repos.activities.byId(parentId))) {
      throw missingParent()
    }
    const typeId = activity.typeId ?? null
    const given = activity.fields ?? {}
    const fields = parseFieldValues(await valueFieldsOf(repos, typeId, Object.keys(given)), given)
    const number = nextNumbers.get(area.id) ?? (await repos.activities.maxNumberInArea(area.id)) + 1
    nextNumbers.set(area.id, number + 1)
    batchIds.add(id)

    const timestamp = addSeconds(batchStart, index / 1000)
    await writeContent(repos, ownerOf(id), activity)
    rows.push({
      id,
      areaId: area.id,
      goalId: await requireGoal(repos, activity.goalId ?? null),
      parentId,
      typeId,
      dueDate: requireDueDate(activity.dueDate ?? null),
      number,
      title: activity.title,
      status: activity.status,
      reopenStatus: isOpenStatus(activity.status) ? activity.status : "todo",
      origin: activity.origin ?? null,
      timer: activity.timer ? parseTimerConfig(activity.timer) : null,
      generated: activity.generated ?? null,
      series: activity.series ?? false,
      derivedFrom: await contentHeadOf(repos, ownerOf(id)),
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: activity.status === "done" ? timestamp : null,
    })
    values.push(
      ...Object.entries(fields).map(([fieldId, value]) => ({
        activityId: id,
        fieldId,
        value,
        updatedAt: timestamp,
      }))
    )
    created.push({ id, key: activityKey(area.key, number) })
  }

  await repos.activities.insertMany(rows)
  await repos.activityFieldValues.upsertMany(values)
  return created
}

import { afterEach, describe, expect, it } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import type { FieldValue } from "../domain/fields"
import { makeRepos } from "../repositories"
import { activityFieldValues, activityTypeFields } from "../schema/activity-types"
import { deletions } from "../schema/deletions"
import { deletionKey, type DeletionKind } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const setValue = (activityId: string, fieldId: string, value: FieldValue) =>
    repos.activityFieldValues.upsert({ activityId, fieldId, value, updatedAt: parseUtc(now()) })
  const valuesOf = async (activityId: string) =>
    Object.fromEntries(
      (await repos.activityFieldValues.listForActivity(activityId)).map((row) => [
        row.fieldId,
        row.value,
      ])
    )
  const markDeleted = (kind: DeletionKind, id: string) =>
    handle.db.insert(deletions).values({
      ownerKey: deletionKey(kind, id),
      workspaceId: WORKSPACES.mine,
      deletedAt: parseUtc(now()),
    })
  return { db: handle.db, caller, repos, setValue, valuesOf, markDeleted }
}

const setupBook = async () => {
  const context = await setup()
  const { caller } = context
  const book = await caller.activityTypes.create({ ...mine, name: " Book ", color: "chart-1" })
  const author = await caller.activityFields.addToType({
    ...mine,
    typeId: book.id,
    name: "Author",
    kind: "text",
  })
  const format = await caller.activityFields.addToType({
    ...mine,
    typeId: book.id,
    name: "Format",
    kind: "choice",
    options: [{ label: "Paper" }, { label: "Ebook" }, { label: " " }],
  })
  return { ...context, book, author, format }
}

// Workout (Effort, Avg HR) › Boxing (Rounds) and Strength (Sets), plus Practice (Focus).
const setupTree = async () => {
  const context = await setup()
  const { caller } = context
  const addField = (typeId: string, name: string, kind: "rating" | "number" | "choice") =>
    caller.activityFields.addToType({ ...mine, typeId, name, kind })
  const workout = await caller.activityTypes.create({ ...mine, name: "Workout", color: "chart-1" })
  const effort = await addField(workout.id, "Effort", "rating")
  const avgHr = await addField(workout.id, "Avg HR", "number")
  const boxing = await caller.activityTypes.create({
    ...mine,
    name: "Boxing",
    color: "chart-1",
    parentId: workout.id,
  })
  const rounds = await addField(boxing.id, "Rounds", "number")
  const strength = await caller.activityTypes.create({
    ...mine,
    name: "Strength",
    color: "chart-2",
    parentId: workout.id,
  })
  const sets = await addField(strength.id, "Sets", "number")
  const practice = await caller.activityTypes.create({
    ...mine,
    name: "Practice",
    color: "chart-4",
  })
  const focus = await caller.activityFields.addToType({
    ...mine,
    typeId: practice.id,
    name: "Focus",
    kind: "choice",
    options: [{ label: "Scales" }, { label: "Repertoire" }],
  })
  return {
    ...context,
    workout,
    boxing,
    strength,
    practice,
    effort,
    avgHr,
    rounds,
    sets,
    focus,
  }
}

const names = (fields: { name: string }[]) => fields.map((field) => field.name)

describe("activity types", () => {
  it("creates a type with no status names or timer and lists its fields in order", async () => {
    const { caller, book, author, format } = await setupBook()

    expect(await caller.activityTypes.byId({ ...mine, id: book.id })).toMatchObject({
      workspaceId: WORKSPACES.mine,
      name: "Book",
      color: "chart-1",
      parentId: null,
      icon: null,
      statusNames: {},
      timer: null,
    })
    const fields = await caller.activityTypes.fields({ ...mine, typeId: book.id })
    expect(fields.map((field) => field.id)).toEqual([author.id, format.id])
    expect(format.options.map((option) => option.label)).toEqual(["Paper", "Ebook"])
  })

  it("lists types oldest first", async () => {
    const { caller } = await setup()
    const first = await caller.activityTypes.create({ ...mine, name: "Book", color: "chart-1" })
    const second = await caller.activityTypes.create({ ...mine, name: "Article", color: "chart-2" })

    expect((await caller.activityTypes.list(mine)).map((type) => type.id)).toEqual([
      first.id,
      second.id,
    ])
  })

  it("creates a type with an icon, changes it and clears it", async () => {
    const { caller } = await setup()
    const type = await caller.activityTypes.create({
      ...mine,
      name: "Boxing",
      color: "chart-1",
      icon: "phosphor:boxing-glove:neutral",
    })
    expect(type.icon).toBe("phosphor:boxing-glove:neutral")

    await caller.activityTypes.update({ ...mine, id: type.id, icon: "🥊" })
    expect((await caller.activityTypes.byId({ ...mine, id: type.id }))?.icon).toBe("🥊")

    await caller.activityTypes.update({ ...mine, id: type.id, icon: null })
    expect((await caller.activityTypes.byId({ ...mine, id: type.id }))?.icon).toBeNull()
  })

  it("renames and recolours a type and bumps its updatedAt", async () => {
    const { caller, book } = await setupBook()

    const updated = await caller.activityTypes.update({
      ...mine,
      id: book.id,
      name: " Novel ",
      color: "#4f86b8",
    })

    expect(updated).toMatchObject({ name: "Novel", color: "#4f86b8" })
    expect(updated!.updatedAt >= book.updatedAt).toBe(true)
  })

  it("requires names for types and fields", async () => {
    const { caller, book } = await setupBook()

    await expect(
      caller.activityTypes.create({ ...mine, name: "  ", color: "chart-2" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A type needs a name." })
    await expect(
      caller.activityTypes.update({ ...mine, id: book.id, name: "" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A type needs a name." })
    await expect(
      caller.activityFields.addToType({ ...mine, typeId: book.id, name: "", kind: "number" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A field needs a name." })
    expect(await caller.activityTypes.fields({ ...mine, typeId: book.id })).toHaveLength(2)
  })

  it("keeps only the status names that are filled in", async () => {
    const { caller, book } = await setupBook()

    await caller.activityTypes.update({
      ...mine,
      id: book.id,
      statusNames: { backlog: " Want to read ", todo: "  ", done: "Read" },
    })

    expect((await caller.activityTypes.byId({ ...mine, id: book.id }))?.statusNames).toEqual({
      backlog: "Want to read",
      done: "Read",
    })
  })

  it("keeps every status name when several are renamed at once", async () => {
    const { caller, book } = await setupBook()

    await Promise.all([
      caller.activityTypes.renameStatus({ ...mine, id: book.id, status: "backlog", name: "Want to read" }),
      caller.activityTypes.renameStatus({ ...mine, id: book.id, status: "progress", name: "Reading" }),
      caller.activityTypes.renameStatus({ ...mine, id: book.id, status: "done", name: " Read " }),
    ])
    expect((await caller.activityTypes.byId({ ...mine, id: book.id }))?.statusNames).toEqual({
      backlog: "Want to read",
      progress: "Reading",
      done: "Read",
    })

    await caller.activityTypes.renameStatus({ ...mine, id: book.id, status: "progress", name: "" })
    expect((await caller.activityTypes.byId({ ...mine, id: book.id }))?.statusNames).toEqual({
      backlog: "Want to read",
      done: "Read",
    })
  })

  it("stores a valid timer, rejects an invalid one, and clears it", async () => {
    const { caller } = await setup()
    const boxing = await caller.activityTypes.create({ ...mine, name: "Boxing", color: "chart-2" })
    expect(boxing.timer).toBeNull()

    const round = { mode: "down" as const, seconds: 180, sound: "bell" as const }
    await caller.activityTypes.update({ ...mine, id: boxing.id, timer: round })
    expect((await caller.activityTypes.byId({ ...mine, id: boxing.id }))?.timer).toEqual(round)

    await expect(
      caller.activityTypes.update({ ...mine, id: boxing.id, timer: { ...round, seconds: 0 } })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await caller.activityTypes.byId({ ...mine, id: boxing.id }))?.timer).toEqual(round)

    await caller.activityTypes.update({ ...mine, id: boxing.id, timer: null })
    expect((await caller.activityTypes.byId({ ...mine, id: boxing.id }))?.timer).toBeNull()
  })

  it("keeps client-supplied ids and refuses ones already used, even by a deleted row", async () => {
    const { caller } = await setup()
    const book = await caller.activityTypes.create({
      ...mine,
      id: "client-type-1",
      name: "Book",
      color: "chart-1",
    })
    const author = await caller.activityFields.addToType({
      ...mine,
      typeId: book.id,
      id: "client-field-1",
      name: "Author",
      kind: "text",
    })
    expect(book.id).toBe("client-type-1")
    expect(author.id).toBe("client-field-1")

    await caller.activityTypes.delete({ ...mine, id: book.id })
    await caller.activityFields.delete({ ...mine, fieldId: author.id })

    await expect(
      caller.activityTypes.create({ ...mine, id: "client-type-1", name: "Again", color: "chart-1" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "client-type-1 is already used." })
    await expect(
      caller.activityFields.create({ ...mine, id: "client-field-1", name: "Again", kind: "text" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "client-field-1 is already used." })
  })

  it("does nothing to a type that does not exist", async () => {
    const { caller } = await setup()

    expect(await caller.activityTypes.update({ ...mine, id: "missing", name: "Book" })).toBeNull()
    expect(await caller.activityTypes.setParent({ ...mine, id: "missing", parentId: null })).toBeNull()
    expect(
      await caller.activityTypes.renameStatus({ ...mine, id: "missing", status: "done", name: "Read" })
    ).toBeNull()
    expect(await caller.activityTypes.delete({ ...mine, id: "missing" })).toBeNull()
    expect(await caller.activityTypes.list(mine)).toEqual([])
  })

  it("deleting a type hides it, drops its field links and keeps the fields and their values", async () => {
    const { db, caller, setValue, valuesOf, book, author } = await setupBook()
    await setValue("act-1", author.id, "Martin Kleppmann")

    expect(await caller.activityTypes.delete({ ...mine, id: book.id })).toEqual({ id: book.id })

    expect(await caller.activityTypes.byId({ ...mine, id: book.id })).toBeNull()
    expect(await caller.activityTypes.list(mine)).toEqual([])
    expect(await caller.activityTypes.fields({ ...mine, typeId: book.id })).toEqual([])
    expect(await caller.activityTypes.fieldLinks(mine)).toEqual([])
    expect(await db.select().from(activityTypeFields)).toEqual([])
    expect(await caller.activityFields.byId({ ...mine, id: author.id })).not.toBeNull()
    expect(await valuesOf("act-1")).toEqual({ [author.id]: "Martin Kleppmann" })
    expect(await db.select().from(deletions)).toMatchObject([
      { ownerKey: deletionKey("activity_type", book.id), workspaceId: WORKSPACES.mine },
    ])
  })
})

describe("subtypes inherit their parent's fields", () => {
  it("lists the parent's fields first, then the subtype's own", async () => {
    const { caller, boxing, workout } = await setupTree()

    const fields = await caller.activityTypes.fields({ ...mine, typeId: boxing.id })

    expect(names(fields)).toEqual(["Effort", "Avg HR", "Rounds"])
    expect(fields.map((field) => field.sourceTypeId)).toEqual([workout.id, workout.id, boxing.id])
  })

  it("gains and loses inherited fields when the type moves, without touching values", async () => {
    const { caller, setValue, valuesOf, boxing, practice, effort } = await setupTree()
    await setValue("pads", effort.id, 4)

    await caller.activityTypes.setParent({ ...mine, id: boxing.id, parentId: practice.id })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Focus",
      "Rounds",
    ])
    expect(await valuesOf("pads")).toEqual({ [effort.id]: 4 })

    await caller.activityTypes.setParent({ ...mine, id: boxing.id, parentId: null })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Rounds",
    ])
  })

  it("rejects loops and trees deeper than three levels", async () => {
    const { caller, workout, boxing, strength } = await setupTree()

    await expect(
      caller.activityTypes.setParent({ ...mine, id: workout.id, parentId: boxing.id })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A type can't sit under itself or one of its subtypes.",
    })
    await expect(
      caller.activityTypes.setParent({ ...mine, id: workout.id, parentId: workout.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    const calisthenics = await caller.activityTypes.create({
      ...mine,
      name: "Calisthenics",
      color: "chart-2",
      parentId: strength.id,
    })
    await expect(
      caller.activityTypes.create({
        ...mine,
        name: "Too deep",
        color: "chart-3",
        parentId: calisthenics.id,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Types go at most 3 levels deep." })
    await expect(
      caller.activityTypes.setParent({ ...mine, id: strength.id, parentId: boxing.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Types go at most 3 levels deep." })

    expect((await caller.activityTypes.byId({ ...mine, id: strength.id }))?.parentId).toBe(workout.id)
    expect(names(await caller.activityTypes.list(mine))).not.toContain("Too deep")
  })

  it("rejects a parent that is missing, deleted or in another workspace", async () => {
    const { caller, practice } = await setupTree()
    const message = "That parent type doesn't exist."
    const theirType = await caller.activityTypes.create({ ...theirs, name: "Theirs", color: "chart-1" })
    const gone = await caller.activityTypes.create({ ...mine, name: "Gone", color: "chart-1" })
    await caller.activityTypes.delete({ ...mine, id: gone.id })

    for (const parentId of ["missing", gone.id, theirType.id]) {
      await expect(
        caller.activityTypes.create({ ...mine, name: "Orphan", color: "chart-1", parentId })
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message })
      await expect(
        caller.activityTypes.setParent({ ...mine, id: practice.id, parentId })
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message })
    }
  })

  it("won't delete a type that still has subtypes", async () => {
    const { caller, workout, boxing, strength } = await setupTree()

    await expect(caller.activityTypes.delete({ ...mine, id: workout.id })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Move or delete the subtypes of Workout first.",
    })
    expect(await caller.activityTypes.byId({ ...mine, id: workout.id })).not.toBeNull()

    await caller.activityTypes.delete({ ...mine, id: boxing.id })
    await caller.activityTypes.delete({ ...mine, id: strength.id })
    await caller.activityTypes.delete({ ...mine, id: workout.id })
    expect(await caller.activityTypes.byId({ ...mine, id: workout.id })).toBeNull()
  })
})

describe("the field library", () => {
  it("lists fields by name, ignoring case", async () => {
    const { caller } = await setup()
    for (const name of ["pages", "Author", "Format"]) {
      await caller.activityFields.create({ ...mine, name, kind: "text" })
    }

    expect(names(await caller.activityFields.list(mine))).toEqual(["Author", "Format", "pages"])
  })

  it("links one field to several types, and only once per type", async () => {
    const { caller, boxing, practice, effort, focus } = await setupTree()

    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    expect(
      await caller.activityFields.linkToType({ ...mine, typeId: boxing.id, fieldId: effort.id })
    ).toBeNull()
    expect(
      await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    ).toBeNull()

    expect(names(await caller.activityTypes.fields({ ...mine, typeId: practice.id }))).toEqual([
      "Focus",
      "Effort",
    ])
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Effort",
      "Avg HR",
      "Rounds",
    ])
    const usage = await caller.activityFields.usage(mine)
    expect(usage[effort.id]?.typeIds).toHaveLength(2)
    expect(usage[focus.id]?.typeIds).toEqual([practice.id])
  })

  it("keys each link by its type and field", async () => {
    const { caller, practice, effort } = await setupTree()

    const link = await caller.activityFields.linkToType({
      ...mine,
      typeId: practice.id,
      fieldId: effort.id,
    })

    expect(link).toMatchObject({
      id: `${practice.id}|${effort.id}`,
      workspaceId: WORKSPACES.mine,
      typeId: practice.id,
      fieldId: effort.id,
    })
  })

  it("appends a linked field after the type's own fields", async () => {
    const { caller, practice, sets, effort } = await setupTree()

    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: sets.id })
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })

    expect(names(await caller.activityTypes.fields({ ...mine, typeId: practice.id }))).toEqual([
      "Focus",
      "Sets",
      "Effort",
    ])
  })

  it("won't link to a type or field that doesn't exist", async () => {
    const { caller, practice, effort } = await setupTree()

    await expect(
      caller.activityFields.linkToType({ ...mine, typeId: "missing", fieldId: effort.id })
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "The type for this field does not exist.",
    })
    await expect(
      caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "That field does not exist." })
    await expect(
      caller.activityFields.addToType({ ...mine, typeId: "missing", name: "Lost", kind: "text" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(names(await caller.activityFields.list(mine))).not.toContain("Lost")
  })

  it("won't make a second field with the same name, ignoring case but not accents", async () => {
    const { caller, practice } = await setupTree()

    await expect(
      caller.activityFields.create({ ...mine, name: " effort ", kind: "number" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "There is already a field called Effort." })
    await expect(
      caller.activityFields.addToType({ ...mine, typeId: practice.id, name: "AVG HR", kind: "text" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: practice.id }))).toEqual([
      "Focus",
    ])

    const accented = await caller.activityFields.create({ ...mine, name: "Éffort", kind: "number" })
    expect(accented.name).toBe("Éffort")
  })

  it("won't rename a field to a name another field has", async () => {
    const { caller, effort, avgHr } = await setupTree()

    await expect(
      caller.activityFields.rename({ ...mine, fieldId: avgHr.id, name: "EFFORT" })
    ).rejects.toMatchObject({ code: "CONFLICT", message: "There is already a field called Effort." })
    expect((await caller.activityFields.byId({ ...mine, id: avgHr.id }))?.name).toBe("Avg HR")

    await caller.activityFields.rename({ ...mine, fieldId: effort.id, name: "effort" })
    expect((await caller.activityFields.byId({ ...mine, id: effort.id }))?.name).toBe("effort")
  })

  it("renaming a field keeps every stored value", async () => {
    const { caller, setValue, valuesOf, author } = await setupBook()
    await setValue("act-1", author.id, "Martin Kleppmann")

    await caller.activityFields.rename({ ...mine, fieldId: author.id, name: "Written by" })

    expect(await valuesOf("act-1")).toEqual({ [author.id]: "Martin Kleppmann" })
  })

  it("removing a field from a type keeps the values activities hold for it", async () => {
    const { caller, setValue, valuesOf, book, author } = await setupBook()
    await setValue("act-1", author.id, "Martin Kleppmann")

    expect(
      await caller.activityFields.unlinkFromType({ ...mine, typeId: book.id, fieldId: author.id })
    ).toBe(true)

    expect(
      (await caller.activityTypes.fields({ ...mine, typeId: book.id })).map((field) => field.id)
    ).not.toContain(author.id)
    expect(await caller.activityFields.byId({ ...mine, id: author.id })).not.toBeNull()
    expect(await valuesOf("act-1")).toEqual({ [author.id]: "Martin Kleppmann" })

    await caller.activityFields.linkToType({ ...mine, typeId: book.id, fieldId: author.id })
    expect(
      (await caller.activityTypes.fields({ ...mine, typeId: book.id })).map((field) => field.id)
    ).toContain(author.id)
  })

  it("deleting a field takes it off every type and every activity", async () => {
    const { db, caller, setValue, valuesOf, practice, boxing, effort, rounds } = await setupTree()
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    await setValue("pads", effort.id, 3)
    await setValue("pads", rounds.id, 8)
    expect((await caller.activityFields.usage(mine))[effort.id]?.valueCount).toBe(1)

    expect(await caller.activityFields.delete({ ...mine, fieldId: effort.id })).toEqual({
      id: effort.id,
    })

    expect(names(await caller.activityTypes.fields({ ...mine, typeId: practice.id }))).toEqual([
      "Focus",
    ])
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Avg HR",
      "Rounds",
    ])
    expect(await caller.activityFields.byId({ ...mine, id: effort.id })).toBeNull()
    expect(names(await caller.activityFields.list(mine))).not.toContain("Effort")
    expect(await valuesOf("pads")).toEqual({ [rounds.id]: 8 })
    expect(
      (await db.select().from(activityFieldValues)).map((row) => row.fieldId)
    ).toEqual([rounds.id])
    expect((await caller.activityFields.usage(mine))[effort.id]).toBeUndefined()

    const again = await caller.activityFields.create({ ...mine, name: "Effort", kind: "rating" })
    expect(again.id).not.toBe(effort.id)
  })

  it("does nothing to a field that does not exist", async () => {
    const { caller } = await setup()

    expect(await caller.activityFields.rename({ ...mine, fieldId: "missing", name: "X" })).toBeNull()
    expect(
      await caller.activityFields.addOption({ ...mine, fieldId: "missing", label: "X" })
    ).toBeNull()
    expect(await caller.activityFields.delete({ ...mine, fieldId: "missing" })).toBeNull()
    expect(
      await caller.activityFields.unlinkFromType({ ...mine, typeId: "missing", fieldId: "missing" })
    ).toBe(false)
  })

  it("counts each field's types and the values of live activities", async () => {
    const { caller, setValue, markDeleted, practice, effort, focus, rounds } = await setupTree()
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    await setValue("pads", effort.id, 3)
    await setValue("bag", effort.id, 4)
    await setValue("gone", effort.id, 5)
    await setValue("bag", rounds.id, 6)
    await markDeleted("activity", "gone")

    const usage = await caller.activityFields.usage(mine)

    expect(usage[effort.id]).toEqual({ typeIds: expect.any(Array), valueCount: 2 })
    expect(usage[effort.id]?.typeIds).toHaveLength(2)
    expect(usage[rounds.id]?.valueCount).toBe(1)
    expect(usage[focus.id]).toEqual({ typeIds: [practice.id], valueCount: 0 })
  })
})

describe("choice options", () => {
  it("only choice fields take options, and an option id is kept once", async () => {
    const { caller, book, author, format } = await setupBook()

    const pages = await caller.activityFields.addToType({
      ...mine,
      typeId: book.id,
      name: "Pages",
      kind: "number",
      options: [{ label: "ignored" }],
    })
    expect(pages.options).toEqual([])

    await expect(
      caller.activityFields.setOptions({ ...mine, fieldId: author.id, options: [{ label: "Nope" }] })
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Only choice fields have options." })

    const [paper] = format.options
    await caller.activityFields.setOptions({
      ...mine,
      fieldId: format.id,
      options: [
        { id: paper!.id, label: "Paper" },
        { id: paper!.id, label: "Paper again" },
      ],
    })
    expect((await caller.activityFields.byId({ ...mine, id: format.id }))?.options).toEqual([
      { id: paper!.id, label: "Paper" },
    ])
  })

  it("keeps a client-supplied option id", async () => {
    const { caller, format } = await setupBook()

    const changed = await caller.activityFields.addOption({
      ...mine,
      fieldId: format.id,
      id: "client-option-1",
      label: " Audio ",
    })

    expect(changed?.options.at(-1)).toEqual({ id: "client-option-1", label: "Audio" })
  })

  it("keeps every option when several are added, renamed or removed at once", async () => {
    const { caller, book, format } = await setupBook()
    const [paper, ebook] = format.options

    await Promise.all([
      caller.activityFields.addOption({ ...mine, fieldId: format.id, label: "Audio" }),
      caller.activityFields.addOption({ ...mine, fieldId: format.id, label: "Comic" }),
      caller.activityFields.renameOption({
        ...mine,
        fieldId: format.id,
        optionId: paper!.id,
        label: "Hardback",
      }),
      caller.activityFields.removeOption({ ...mine, fieldId: format.id, optionId: ebook!.id }),
    ])

    const [, saved] = await caller.activityTypes.fields({ ...mine, typeId: book.id })
    expect(saved?.options.map((option) => option.label)).toEqual(["Hardback", "Audio", "Comic"])
  })

  it("renaming an option to nothing removes it", async () => {
    const { caller, format } = await setupBook()
    const [paper, ebook] = format.options

    await caller.activityFields.renameOption({
      ...mine,
      fieldId: format.id,
      optionId: paper!.id,
      label: "  ",
    })

    expect((await caller.activityFields.byId({ ...mine, id: format.id }))?.options).toEqual([ebook])
  })

  it("removing an option drops the values that used it and leaves the rest", async () => {
    const { caller, setValue, valuesOf, author, format } = await setupBook()
    const [paper, ebook] = format.options
    await setValue("ddia", author.id, "Martin Kleppmann")
    await setValue("ddia", format.id, ebook!.id)
    await setValue("sicp", format.id, paper!.id)

    await caller.activityFields.setOptions({
      ...mine,
      fieldId: format.id,
      options: [{ id: paper!.id, label: "Paper" }],
    })

    expect(await valuesOf("ddia")).toEqual({ [author.id]: "Martin Kleppmann" })
    expect(await valuesOf("sicp")).toEqual({ [format.id]: paper!.id })
  })

  it("removing one multiple-choice option keeps the rest of each selection", async () => {
    const { caller, setValue, valuesOf, book } = await setupBook()
    const topics = await caller.activityFields.addToType({
      ...mine,
      typeId: book.id,
      name: "Topics",
      kind: "multiChoice",
      options: [{ label: "Systems" }, { label: "Databases" }],
    })
    const [systems, databases] = topics.options
    await setValue("ddia", topics.id, [systems!.id, databases!.id])
    await setValue("sql", topics.id, [databases!.id])

    await caller.activityFields.setOptions({
      ...mine,
      fieldId: topics.id,
      options: [{ id: systems!.id, label: "Systems" }],
    })

    expect(await valuesOf("ddia")).toEqual({ [topics.id]: [systems!.id] })
    expect(await valuesOf("sql")).toEqual({})
  })

  it("removing an option clears it on activities of every type that has the field", async () => {
    const { caller, setValue, valuesOf, boxing, focus } = await setupTree()
    await caller.activityFields.linkToType({ ...mine, typeId: boxing.id, fieldId: focus.id })
    const [scales, repertoire] = focus.options
    await setValue("guitar", focus.id, scales!.id)
    await setValue("pads", focus.id, scales!.id)
    await setValue("piano", focus.id, repertoire!.id)

    expect(
      await caller.activityFields.optionValueCount({
        ...mine,
        fieldId: focus.id,
        optionId: scales!.id,
      })
    ).toBe(2)
    await caller.activityFields.removeOption({ ...mine, fieldId: focus.id, optionId: scales!.id })

    expect(await valuesOf("guitar")).toEqual({})
    expect(await valuesOf("pads")).toEqual({})
    expect(await valuesOf("piano")).toEqual({ [focus.id]: repertoire!.id })
  })

  it("counts an option inside multiple-choice values and skips deleted activities", async () => {
    const { caller, setValue, markDeleted, book } = await setupBook()
    const topics = await caller.activityFields.addToType({
      ...mine,
      typeId: book.id,
      name: "Topics",
      kind: "multiChoice",
      options: [{ label: "Systems" }, { label: "Databases" }],
    })
    const [systems, databases] = topics.options
    await setValue("ddia", topics.id, [systems!.id, databases!.id])
    await setValue("sql", topics.id, [databases!.id])
    await setValue("gone", topics.id, [databases!.id])
    await markDeleted("activity", "gone")

    expect(
      await caller.activityFields.optionValueCount({
        ...mine,
        fieldId: topics.id,
        optionId: databases!.id,
      })
    ).toBe(2)
  })
})

describe("field values", () => {
  it("keys each value by its activity and field and overwrites it in place", async () => {
    const { db, repos, setValue, valuesOf, author } = await setupBook()

    await setValue("ddia", author.id, "Martin")
    await setValue("ddia", author.id, "Martin Kleppmann")

    expect(await db.select().from(activityFieldValues)).toMatchObject([
      { id: `ddia|${author.id}`, activityId: "ddia", fieldId: author.id, value: "Martin Kleppmann" },
    ])
    expect(await valuesOf("ddia")).toEqual({ [author.id]: "Martin Kleppmann" })

    expect(await repos.activityFieldValues.deleteOne("ddia", author.id)).toBe(true)
    expect(await valuesOf("ddia")).toEqual({})
  })

  it("writes and reads many activities' values, hiding deleted fields", async () => {
    const { repos, markDeleted, author, format } = await setupBook()
    const updatedAt = parseUtc(now())

    expect(
      await repos.activityFieldValues.upsertMany([
        { activityId: "ddia", fieldId: author.id, value: "Martin Kleppmann", updatedAt },
        { activityId: "ddia", fieldId: format.id, value: format.options[0]!.id, updatedAt },
        { activityId: "sicp", fieldId: author.id, value: "Abelson", updatedAt },
      ])
    ).toBe(3)
    await markDeleted("activity_field", format.id)

    expect(
      (await repos.activityFieldValues.listForActivities(["ddia", "sicp"])).map((row) => [
        row.activityId,
        row.fieldId,
      ])
    ).toEqual([
      ["ddia", author.id],
      ["sicp", author.id],
    ])
    expect(await repos.activityFieldValues.listForActivities([])).toEqual([])

    expect(await repos.activityFieldValues.deleteForActivity("ddia")).toBe(2)
    expect(await repos.activityFieldValues.listForActivity("ddia")).toEqual([])
  })

  it("never overwrites another workspace's value with the same key", async () => {
    const { db, repos, author } = await setupBook()
    const updatedAt = parseUtc(now())
    await repos.activityFieldValues.upsert({
      activityId: "ddia",
      fieldId: author.id,
      value: "Martin Kleppmann",
      updatedAt,
    })

    const theirRepos = makeRepos(db, WORKSPACES.theirs)
    expect(
      await theirRepos.activityFieldValues.upsert({
        activityId: "ddia",
        fieldId: author.id,
        value: "Hijacked",
        updatedAt,
      })
    ).toBe(false)
    expect(await theirRepos.activityFieldValues.deleteOne("ddia", author.id)).toBe(false)

    expect(await db.select().from(activityFieldValues)).toMatchObject([
      { workspaceId: WORKSPACES.mine, value: "Martin Kleppmann" },
    ])
  })
})

describe("workspace isolation", () => {
  it("never reads or changes another workspace's types or fields", async () => {
    const { caller, setValue, valuesOf, book, author, format } = await setupBook()
    await setValue("ddia", author.id, "Martin Kleppmann")
    await setValue("ddia", format.id, format.options[0]!.id)

    expect(await caller.activityTypes.byId({ ...theirs, id: book.id })).toBeNull()
    expect(await caller.activityTypes.list(theirs)).toEqual([])
    expect(await caller.activityTypes.fields({ ...theirs, typeId: book.id })).toEqual([])
    expect(await caller.activityTypes.fieldLinks(theirs)).toEqual([])
    expect(await caller.activityFields.list(theirs)).toEqual([])
    expect(await caller.activityFields.byId({ ...theirs, id: author.id })).toBeNull()
    expect(await caller.activityFields.usage(theirs)).toEqual({})
    expect(
      await caller.activityFields.optionValueCount({
        ...theirs,
        fieldId: format.id,
        optionId: format.options[0]!.id,
      })
    ).toBe(0)

    expect(
      await caller.activityTypes.update({ ...theirs, id: book.id, name: "Hijacked" })
    ).toBeNull()
    expect(
      await caller.activityTypes.renameStatus({ ...theirs, id: book.id, status: "done", name: "X" })
    ).toBeNull()
    expect(await caller.activityTypes.setParent({ ...theirs, id: book.id, parentId: null })).toBeNull()
    expect(
      await caller.activityFields.rename({ ...theirs, fieldId: author.id, name: "Hijacked" })
    ).toBeNull()
    expect(
      await caller.activityFields.removeOption({
        ...theirs,
        fieldId: format.id,
        optionId: format.options[0]!.id,
      })
    ).toBeNull()
    expect(
      await caller.activityFields.unlinkFromType({ ...theirs, typeId: book.id, fieldId: author.id })
    ).toBe(false)
    expect(await caller.activityFields.delete({ ...theirs, fieldId: author.id })).toBeNull()
    expect(await caller.activityTypes.delete({ ...theirs, id: book.id })).toBeNull()
    await expect(
      caller.activityFields.linkToType({ ...theirs, typeId: book.id, fieldId: author.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      caller.activityFields.addToType({ ...theirs, typeId: book.id, name: "Sneaky", kind: "text" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })

    const theirType = await caller.activityTypes.create({ ...theirs, name: "Theirs", color: "chart-3" })
    await expect(
      caller.activityFields.linkToType({ ...theirs, typeId: theirType.id, fieldId: author.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "That field does not exist." })
    const theirAuthor = await caller.activityFields.create({ ...theirs, name: "Author", kind: "number" })
    expect(theirAuthor.name).toBe("Author")

    expect(await caller.activityTypes.byId({ ...mine, id: book.id })).toMatchObject({ name: "Book" })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: book.id }))).toEqual([
      "Author",
      "Format",
    ])
    expect(await valuesOf("ddia")).toEqual({
      [author.id]: "Martin Kleppmann",
      [format.id]: format.options[0]!.id,
    })
  })
})

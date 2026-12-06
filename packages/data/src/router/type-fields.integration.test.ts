import { afterEach, describe, expect, it } from "vitest"
import { now, parseUtc } from "@knight-os/core/datetime"
import { makeRepos } from "../repositories"
import { deletionKey } from "../schema/helpers"
import { openDataCaller, WORKSPACES } from "../test/data-caller"

const opened: Array<{ close: () => Promise<void> | void }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((handle) => handle.close()))
})

const mine = { workspace: WORKSPACES.mine }
const theirs = { workspace: WORKSPACES.theirs }

type ActivityInput = Parameters<
  Awaited<ReturnType<typeof openDataCaller>>["caller"]["activities"]["createMany"]
>[0]["activities"][number]

// Workout (Effort, Avg HR) › Boxing (Rounds) and Strength (Sets), plus Practice (Focus).
const setup = async () => {
  const { handle, caller } = await openDataCaller()
  opened.push(handle)
  const repos = makeRepos(handle.db, WORKSPACES.mine)
  const home = await caller.areas.ensureDefault({ ...mine, workspaceName: "Training" })
  const addField = (typeId: string, name: string, kind: "rating" | "number") =>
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
  const create = async (title: string, extra: Partial<ActivityInput> = {}) => {
    const [created] = await caller.activities.createMany({
      ...mine,
      activities: [{ areaId: home.id, title, status: "todo", ...extra }],
    })
    return created!
  }
  const fieldsOf = async (id: string) =>
    (await caller.activities.byId({ ...mine, id }))?.fields
  return {
    caller,
    repos,
    home,
    create,
    fieldsOf,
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

describe("subtypes inherit their parent's fields", () => {
  it("lists the parent's fields first, then the subtype's own", async () => {
    const { caller, boxing, workout } = await setup()
    const fields = await caller.activityTypes.fields({ ...mine, typeId: boxing.id })
    expect(names(fields)).toEqual(["Effort", "Avg HR", "Rounds"])
    expect(fields.map((field) => field.sourceTypeId)).toEqual([workout.id, workout.id, boxing.id])
  })

  it("takes values for inherited fields when an activity is created or edited", async () => {
    const { caller, create, fieldsOf, boxing, effort, avgHr, rounds } = await setup()
    const row = await create("Pads", {
      typeId: boxing.id,
      fields: { [effort.id]: 4, [rounds.id]: 8 },
    })
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: avgHr.id, value: 152 })
    expect(await fieldsOf(row.id)).toEqual({
      [effort.id]: 4,
      [avgHr.id]: 152,
      [rounds.id]: 8,
    })
  })

  it("rejects a value that doesn't fit the field, creating nothing", async () => {
    const { caller, create, boxing, effort } = await setup()
    await expect(
      create("Pads", { typeId: boxing.id, fields: { [effort.id]: 9 } })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await caller.activities.list(mine)).toEqual([])
  })

  it("gains and loses inherited fields when the type moves, without touching values", async () => {
    const { caller, create, fieldsOf, boxing, practice, effort, focus } = await setup()
    const row = await create("Pads", { typeId: boxing.id, fields: { [effort.id]: 4 } })
    await caller.activityTypes.setParent({ ...mine, id: boxing.id, parentId: practice.id })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Focus",
      "Rounds",
    ])
    expect(await fieldsOf(row.id)).toEqual({ [effort.id]: 4 })
    await caller.activities.setFieldValue({
      ...mine,
      id: row.id,
      fieldId: focus.id,
      value: focus.options[0]!.id,
    })
    await caller.activityTypes.setParent({ ...mine, id: boxing.id, parentId: null })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Rounds",
    ])
    expect(await fieldsOf(row.id)).toEqual({
      [effort.id]: 4,
      [focus.id]: focus.options[0]!.id,
    })
  })

  it("rejects loops and trees deeper than three levels", async () => {
    const { caller, workout, boxing, strength } = await setup()
    await expect(
      caller.activityTypes.setParent({ ...mine, id: workout.id, parentId: boxing.id })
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
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      caller.activityTypes.setParent({ ...mine, id: strength.id, parentId: boxing.id })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await caller.activityTypes.byId({ ...mine, id: strength.id }))?.parentId).toBe(
      workout.id
    )
  })

  it("won't delete a type that still has subtypes", async () => {
    const { caller, workout, boxing, strength } = await setup()
    await expect(caller.activityTypes.delete({ ...mine, id: workout.id })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await caller.activityTypes.delete({ ...mine, id: boxing.id })
    await caller.activityTypes.delete({ ...mine, id: strength.id })
    await caller.activityTypes.delete({ ...mine, id: workout.id })
    expect(await caller.activityTypes.byId({ ...mine, id: workout.id })).toBeNull()
  })
})

describe("fields shared across types", () => {
  it("links one field to several types, and only once per type", async () => {
    const { caller, boxing, practice, effort, focus } = await setup()
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    await caller.activityFields.linkToType({ ...mine, typeId: boxing.id, fieldId: effort.id })
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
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

  it("won't make a second field with the same name", async () => {
    const { caller, practice } = await setup()
    await expect(
      caller.activityFields.create({ ...mine, name: " effort ", kind: "number" })
    ).rejects.toThrow("There is already a field called Effort.")
    await expect(
      caller.activityFields.addToType({
        ...mine,
        typeId: practice.id,
        name: "AVG HR",
        kind: "text",
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("keeps every value when an activity changes type, and the held ones stay editable", async () => {
    const { caller, create, fieldsOf, boxing, strength, effort, rounds, sets } = await setup()
    const row = await create("Session", {
      typeId: boxing.id,
      fields: { [effort.id]: 4, [rounds.id]: 8 },
    })
    await caller.activities.changeType({ ...mine, id: row.id, typeId: strength.id })
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: sets.id, value: 5 })
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: rounds.id, value: 10 })
    expect(await fieldsOf(row.id)).toEqual({
      [effort.id]: 4,
      [rounds.id]: 10,
      [sets.id]: 5,
    })
    expect((await caller.activities.summary({ ...mine, id: row.id }))?.details).toBe(
      "Effort 4 of 5 · Sets 5 · Rounds 10"
    )
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: rounds.id, value: null })
    await expect(
      caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: rounds.id, value: 3 })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("won't change to a type that doesn't exist", async () => {
    const { caller, create, boxing } = await setup()
    const row = await create("Session", { typeId: boxing.id })
    await expect(
      caller.activities.changeType({ ...mine, id: row.id, typeId: "missing" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(create("Other", { typeId: "missing" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
  })

  it("removing an option clears it on activities of every type that has the field", async () => {
    const { caller, create, fieldsOf, practice, boxing, focus } = await setup()
    await caller.activityFields.linkToType({ ...mine, typeId: boxing.id, fieldId: focus.id })
    const [scales, repertoire] = focus.options
    const guitar = await create("Guitar", {
      typeId: practice.id,
      fields: { [focus.id]: scales!.id },
    })
    const pads = await create("Pads", { typeId: boxing.id, fields: { [focus.id]: scales!.id } })
    const piano = await create("Piano", {
      typeId: practice.id,
      fields: { [focus.id]: repertoire!.id },
    })
    expect(
      await caller.activityFields.optionValueCount({
        ...mine,
        fieldId: focus.id,
        optionId: scales!.id,
      })
    ).toBe(2)
    await caller.activityFields.removeOption({ ...mine, fieldId: focus.id, optionId: scales!.id })
    expect(await fieldsOf(guitar.id)).toEqual({})
    expect(await fieldsOf(pads.id)).toEqual({})
    expect(await fieldsOf(piano.id)).toEqual({ [focus.id]: repertoire!.id })
  })

  it("deleting a field takes it off every type and every activity", async () => {
    const { caller, create, fieldsOf, practice, boxing, effort } = await setup()
    await caller.activityFields.linkToType({ ...mine, typeId: practice.id, fieldId: effort.id })
    const row = await create("Pads", { typeId: boxing.id, fields: { [effort.id]: 3 } })
    expect((await caller.activityFields.usage(mine))[effort.id]?.valueCount).toBe(1)
    await caller.activityFields.delete({ ...mine, fieldId: effort.id })
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: practice.id }))).toEqual([
      "Focus",
    ])
    expect(names(await caller.activityTypes.fields({ ...mine, typeId: boxing.id }))).toEqual([
      "Avg HR",
      "Rounds",
    ])
    expect(await fieldsOf(row.id)).toEqual({})
  })

  it("won't rename a field to a name another field has", async () => {
    const { caller, effort, avgHr } = await setup()
    await expect(
      caller.activityFields.rename({ ...mine, fieldId: avgHr.id, name: "EFFORT" })
    ).rejects.toThrow("There is already a field called Effort.")
    expect((await caller.activityFields.byId({ ...mine, id: avgHr.id }))?.name).toBe("Avg HR")
    await caller.activityFields.rename({ ...mine, fieldId: effort.id, name: "effort" })
    expect((await caller.activityFields.byId({ ...mine, id: effort.id }))?.name).toBe("effort")
  })
})

describe("deleting a type", () => {
  it("leaves its activities without a type but with every value", async () => {
    const { caller, create, fieldsOf, boxing, strength, effort, rounds } = await setup()
    const row = await create("Pads", {
      typeId: strength.id,
      fields: { [effort.id]: 4 },
    })
    const other = await create("Bag", { typeId: boxing.id, fields: { [rounds.id]: 6 } })
    expect(await caller.activityTypes.activityCount({ ...mine, typeId: strength.id })).toBe(1)

    await caller.activityTypes.delete({ ...mine, id: strength.id })
    const after = await caller.activities.byId({ ...mine, id: row.id })
    expect(after).toMatchObject({ typeId: null, fields: { [effort.id]: 4 } })
    expect((await caller.activities.byId({ ...mine, id: other.id }))?.typeId).toBe(boxing.id)
    expect(await caller.activityTypes.activityCount({ ...mine, typeId: strength.id })).toBe(0)
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: effort.id, value: 5 })
    expect(await fieldsOf(row.id)).toEqual({ [effort.id]: 5 })
  })

  it("brings back a hidden activity with every value and no type if its type is gone", async () => {
    const { caller, repos, create, fieldsOf, boxing, strength, effort, rounds } = await setup()
    const row = await create("Pads", {
      typeId: boxing.id,
      fields: { [effort.id]: 4, [rounds.id]: 8 },
    })
    await caller.activities.changeType({ ...mine, id: row.id, typeId: strength.id })
    await repos.deletions.mark(deletionKey("activity", row.id), parseUtc(now()))
    expect(await caller.activities.byId({ ...mine, id: row.id })).toBeNull()

    await caller.activityTypes.delete({ ...mine, id: strength.id })
    await repos.deletions.unmark(deletionKey("activity", row.id))
    const restored = await caller.activities.byId({ ...mine, id: row.id })
    expect(restored?.typeId).toBeNull()
    expect(restored?.fields).toEqual({ [effort.id]: 4, [rounds.id]: 8 })
    await caller.activities.setFieldValue({ ...mine, id: row.id, fieldId: rounds.id, value: 9 })
    expect((await fieldsOf(row.id))?.[rounds.id]).toBe(9)
  })
})

describe("type detail", () => {
  it("returns the type, its fields, its own field ids and its activity count", async () => {
    const { caller, create, boxing, effort, avgHr, rounds } = await setup()
    await create("Pads", { typeId: boxing.id })
    await create("Bag", { typeId: boxing.id })
    const detail = await caller.activityTypes.detail({ ...mine, id: boxing.id })
    expect(detail).toMatchObject({
      type: { id: boxing.id, name: "Boxing" },
      ownFieldIds: [rounds.id],
      activityCount: 2,
    })
    expect(detail?.fields.map((field) => field.id)).toEqual([effort.id, avgHr.id, rounds.id])
    expect(await caller.activityTypes.detail({ ...mine, id: "missing" })).toBeNull()
  })
})

describe("workspace isolation", () => {
  it("keeps each workspace's fields and counts to itself", async () => {
    const { caller, create, effort, practice, boxing } = await setup()
    await create("Pads", { typeId: boxing.id, fields: { [effort.id]: 3 } })
    expect(await caller.activityFields.list(theirs)).toEqual([])
    expect(await caller.activityFields.usage(theirs)).toEqual({})
    expect(await caller.activityTypes.activityCount({ ...theirs, typeId: boxing.id })).toBe(0)
    expect(await caller.activityTypes.detail({ ...theirs, id: boxing.id })).toBeNull()
    const other = await caller.activityTypes.create({ ...theirs, name: "Theirs", color: "chart-3" })
    await expect(
      caller.activityFields.linkToType({ ...theirs, typeId: other.id, fieldId: effort.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      caller.activityFields.linkToType({ ...theirs, typeId: practice.id, fieldId: effort.id })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await caller.activityFields.create({ ...theirs, name: "Effort", kind: "number" })
  })
})

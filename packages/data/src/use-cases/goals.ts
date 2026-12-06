import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { isTargetMonth, type GoalStatus } from "../domain/goals"
import type { GoalChanges } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { syncEntityFolderInTx } from "./entity-folders"
import { IdTakenError } from "./errors"

const touch = (
  ctx: UseCaseContext,
  id: string,
  changes: Omit<GoalChanges, "updatedAt">
) => ctx.repos.goals.update(id, { ...changes, updatedAt: parseUtc(now()) })

export const listGoals = (ctx: UseCaseContext) => ctx.repos.goals.list()

export const getGoal = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.goals.byId(input.id)

export const createGoal = (
  ctx: UseCaseContext,
  input: { id?: string; title: string }
) => {
  const id = input.id ?? uuidV7()

  return ctx.withTransaction(async (repos) => {
    if (await repos.goals.existsIncludingDeleted(id)) throw new IdTakenError(id)

    const timestamp = parseUtc(now())
    return repos.goals.insert({
      id,
      workspaceId: ctx.workspaceId,
      title: input.title.trim(),
      status: "one-day",
      targetMonth: null,
      icon: null,
      description: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  })
}

export const saveGoalTitle = (ctx: UseCaseContext, input: { id: string; title: string }) =>
  ctx.withTransaction(async (repos) => {
    const goal = await repos.goals.update(input.id, {
      title: input.title,
      updatedAt: parseUtc(now()),
    })
    if (goal) await syncEntityFolderInTx(repos, { kind: "goal", id: input.id })
    return goal
  })

export const setGoalDescription = (
  ctx: UseCaseContext,
  input: { id: string; description: string | null }
) => touch(ctx, input.id, { description: input.description })

export const setGoalStatus = (
  ctx: UseCaseContext,
  input: { id: string; status: GoalStatus }
) => touch(ctx, input.id, { status: input.status })

export const setGoalTargetMonth = (
  ctx: UseCaseContext,
  input: { id: string; targetMonth: string | null }
) => {
  if (input.targetMonth !== null && !isTargetMonth(input.targetMonth)) {
    throw new BadRequestError("Use a month like 2027-03.")
  }
  return touch(ctx, input.id, { targetMonth: input.targetMonth })
}

export const setGoalIcon = (
  ctx: UseCaseContext,
  input: { id: string; icon: string | null }
) => touch(ctx, input.id, { icon: input.icon })

export const deleteGoal = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.goals.byId(input.id))) return null
    await repos.deletions.mark(deletionKey("goal", input.id), parseUtc(now()))
    return { id: input.id }
  })

export const restoreGoal = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.withTransaction(async (repos) => {
    if (!(await repos.goals.existsIncludingDeleted(input.id))) return false
    return repos.deletions.unmark(deletionKey("goal", input.id))
  })

import { z } from "zod"
import { goalStatusSchema, targetMonthSchema } from "../domain/goals"
import {
  createGoal,
  deleteGoal,
  getGoal,
  listGoals,
  restoreGoal,
  saveGoalTitle,
  setGoalDescription,
  setGoalIcon,
  setGoalStatus,
  setGoalTargetMonth,
} from "../use-cases/goals"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const goalId = z.string().min(1)
const idInput = z.object({ id: goalId })

export const goalsRouter = createDataRouter({
  list: workspaceProcedure.query(({ ctx }) => listGoals(ctx.useCaseContext)),

  byId: workspaceProcedure
    .input(idInput)
    .query(({ ctx, input }) => getGoal(ctx.useCaseContext, { id: input.id })),

  create: workspaceProcedure
    .input(z.object({ id: goalId.optional(), title: z.string() }))
    .mutation(({ ctx, input }) =>
      createGoal(ctx.useCaseContext, { id: input.id, title: input.title })
    ),

  saveTitle: workspaceProcedure
    .input(z.object({ id: goalId, title: z.string() }))
    .mutation(({ ctx, input }) =>
      saveGoalTitle(ctx.useCaseContext, { id: input.id, title: input.title })
    ),

  setDescription: workspaceProcedure
    .input(z.object({ id: goalId, description: z.string().nullable() }))
    .mutation(({ ctx, input }) =>
      setGoalDescription(ctx.useCaseContext, {
        id: input.id,
        description: input.description,
      })
    ),

  setStatus: workspaceProcedure
    .input(z.object({ id: goalId, status: goalStatusSchema }))
    .mutation(({ ctx, input }) =>
      setGoalStatus(ctx.useCaseContext, { id: input.id, status: input.status })
    ),

  setTargetMonth: workspaceProcedure
    .input(z.object({ id: goalId, targetMonth: targetMonthSchema.nullable() }))
    .mutation(({ ctx, input }) =>
      setGoalTargetMonth(ctx.useCaseContext, {
        id: input.id,
        targetMonth: input.targetMonth,
      })
    ),

  setIcon: workspaceProcedure
    .input(z.object({ id: goalId, icon: z.string().nullable() }))
    .mutation(({ ctx, input }) =>
      setGoalIcon(ctx.useCaseContext, { id: input.id, icon: input.icon })
    ),

  delete: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => deleteGoal(ctx.useCaseContext, { id: input.id })),

  restore: workspaceProcedure
    .input(idInput)
    .mutation(({ ctx, input }) => restoreGoal(ctx.useCaseContext, { id: input.id })),
})

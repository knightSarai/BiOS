import { z } from "zod"
import {
  applyRoutineAction,
  getActiveRoutine,
  getPlayingRoutineId,
  getRoutineState,
  moveActivityWithRoutine,
  type RoutineAction,
} from "../use-cases/routines"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)

const from = { from: id.optional() }

export const routineActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("play") }).strict(),
  z.object({ kind: z.literal("playAll") }).strict(),
  z.object({ kind: z.literal("playOnly"), id }).strict(),
  z.object({ kind: z.literal("jumpTo"), id }).strict(),
  z.object({ kind: z.literal("widen") }).strict(),
  z.object({ kind: z.literal("pause") }).strict(),
  z.object({ kind: z.literal("lap"), ...from }).strict(),
  z.object({ kind: z.literal("next"), ...from }).strict(),
  z.object({ kind: z.literal("prev"), ...from }).strict(),
  z.object({ kind: z.literal("toggleDone"), id, ...from }).strict(),
  z.object({ kind: z.literal("startOver") }).strict(),
  z.object({ kind: z.literal("sync") }).strict(),
]) satisfies z.ZodType<RoutineAction>

export const routinesRouter = createDataRouter({
  state: workspaceProcedure
    .input(z.object({ activityId: id }))
    .query(({ ctx, input }) =>
      getRoutineState(ctx.useCaseContext, { activityId: input.activityId })
    ),

  active: workspaceProcedure.query(({ ctx }) => getActiveRoutine(ctx.useCaseContext)),

  playingRoutineId: workspaceProcedure.mutation(({ ctx }) =>
    getPlayingRoutineId(ctx.useCaseContext)
  ),

  act: workspaceProcedure
    .input(
      z.object({
        activityId: id,
        action: routineActionSchema,
        within: id.nullable().optional(),
        reopen: id.nullable().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      applyRoutineAction(ctx.useCaseContext, {
        activityId: input.activityId,
        action: input.action,
        within: input.within,
        reopen: input.reopen,
      })
    ),

  move: workspaceProcedure
    .input(z.object({ id, parentId: id.nullable() }))
    .mutation(({ ctx, input }) =>
      moveActivityWithRoutine(ctx.useCaseContext, { id: input.id, parentId: input.parentId })
    ),
})

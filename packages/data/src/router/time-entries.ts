import { z } from "zod"
import { parseUtc } from "@knight-os/core/datetime"
import { getRunningTimeEntry, listTimeEntries, logTimeEntries } from "../use-cases/time-entries"
import { createDataRouter } from "./init"
import { workspaceProcedure } from "./procedures"

const id = z.string().min(1)

const utcInstant = z.string().transform((value, ctx) => {
  try {
    return parseUtc(value)
  } catch {
    ctx.addIssue({ code: "custom", message: "Expected a UTC timestamp." })
    return z.NEVER
  }
})

export const loggedSpanSchema = z.object({
  id: id.optional(),
  startedAt: utcInstant,
  endedAt: utcInstant,
})

export const loggedSessionSchema = loggedSpanSchema.extend({ activityId: id })

export const timeEntriesRouter = createDataRouter({
  list: workspaceProcedure
    .input(z.object({ activityId: id }))
    .query(({ ctx, input }) =>
      listTimeEntries(ctx.useCaseContext, { activityId: input.activityId })
    ),

  running: workspaceProcedure.query(({ ctx }) => getRunningTimeEntry(ctx.useCaseContext)),

  log: workspaceProcedure
    .input(z.object({ sessions: z.array(loggedSessionSchema).min(1) }))
    .mutation(({ ctx, input }) =>
      logTimeEntries(ctx.useCaseContext, { sessions: input.sessions })
    ),
})

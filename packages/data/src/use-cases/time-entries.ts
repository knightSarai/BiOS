import { now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { logProblem, type LoggedSession } from "../domain/log-time"
import type { Repos } from "../repositories"
import { uuidV7 } from "../schema/helpers"
import type { TimeEntryRow } from "../schema/time-entries"
import type { UseCaseContext } from "./context"
import { IdTakenError } from "./errors"

export type { LoggedSession }

export class InvalidLogError extends BadRequestError {}

export type LoggedSpan = Omit<LoggedSession, "activityId">

export const latestEnd = (sessions: readonly { endedAt: UtcDatetime }[]) =>
  sessions.reduce<UtcDatetime | null>(
    (latest, session) => (latest === null || session.endedAt > latest ? session.endedAt : latest),
    null
  )

// Time typed in afterwards, for sessions done without the timer. Runs inside the caller's
// transaction, so several at once (one per sub-activity) are saved together or not at all.
export const logSessions = async (
  repos: Repos,
  workspaceId: string,
  sessions: readonly LoggedSession[]
): Promise<TimeEntryRow[]> => {
  const at = parseUtc(now())
  const problem = logProblem(sessions, at)
  if (problem !== null) throw new InvalidLogError(problem)

  const batchIds = new Set<string>()
  const rows: TimeEntryRow[] = []
  for (const session of sessions) {
    if (!(await repos.activities.byId(session.activityId))) {
      throw new InvalidLogError("That activity doesn't exist.")
    }
    const id = session.id ?? uuidV7()
    if (batchIds.has(id) || (await repos.timeEntries.existsIncludingDeleted(id))) {
      throw new IdTakenError(id)
    }
    batchIds.add(id)
    rows.push({
      id,
      workspaceId,
      activityId: session.activityId,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      reconciledEnd: null,
      source: "manual",
      recording: null,
      loggedAt: at,
      startedBy: "user",
      by: null,
    })
  }
  await repos.timeEntries.insertMany(rows)
  return rows
}

export const listTimeEntries = (ctx: UseCaseContext, input: { activityId: string }) =>
  ctx.repos.timeEntries.listForActivity(input.activityId)

export const getRunningTimeEntry = (ctx: UseCaseContext) => ctx.repos.timeEntries.running()

export const logTimeEntries = (
  ctx: UseCaseContext,
  input: { sessions: readonly LoggedSession[] }
) => ctx.withTransaction((repos) => logSessions(repos, ctx.workspaceId, input.sessions))

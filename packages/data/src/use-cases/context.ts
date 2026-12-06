import type { WithTransaction } from "../db/transaction"
import type { DataDb } from "../db/types"
import { makeRepos, type Repos } from "../repositories"

export type UseCaseContext = {
  workspaceId: string
  repos: Repos
  withTransaction: <T>(fn: (repos: Repos) => Promise<T>) => Promise<T>
}

export const createUseCaseContext = ({
  workspaceId,
  db,
  withTransaction,
}: {
  workspaceId: string
  db: DataDb
  withTransaction: WithTransaction
}): UseCaseContext => ({
  workspaceId,
  repos: makeRepos(db, workspaceId),
  withTransaction: (fn) => withTransaction((tx) => fn(makeRepos(tx, workspaceId))),
})

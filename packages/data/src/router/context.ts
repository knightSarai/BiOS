import type { WithTransaction } from "../db/transaction"
import type { DataDb } from "../db/types"

export type ResolvedWorkspace = {
  id: string
  slug: string
  db: DataDb
  withTransaction: WithTransaction
}

export type DataContext = {
  resolveWorkspace: (slug: string) => Promise<ResolvedWorkspace>
}

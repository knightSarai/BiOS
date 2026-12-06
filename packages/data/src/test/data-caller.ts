import { createDataCaller, type DataContext } from "../router"
import { openMigratedDb } from "./local-db"

export const WORKSPACES = { mine: "ws-1", theirs: "ws-2" } as const

export const openDataCaller = async () => {
  const handle = await openMigratedDb()
  const context: DataContext = {
    resolveWorkspace: async (slug) => ({
      id: slug,
      slug,
      db: handle.db,
      withTransaction: handle.withTransaction,
    }),
  }
  return { handle, context, caller: createDataCaller(context) }
}

import { connectLocalAppDb } from "./connection"

export const migrateAppDb = async (path: string) => {
  await (await connectLocalAppDb(path)).close()
}

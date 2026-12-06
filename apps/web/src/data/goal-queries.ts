import { queryOptions } from "@tanstack/react-query"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"

const goalListQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.goalList(workspace),
    queryFn: () => dataClient.goals.list.query({ workspace }),
  })

const goalQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.goalDetail(workspace, id),
    queryFn: () => dataClient.goals.byId.query({ workspace, id }),
  })

export { goalListQuery, goalQuery }

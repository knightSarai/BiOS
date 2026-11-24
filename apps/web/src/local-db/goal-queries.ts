import { queryOptions } from "@tanstack/react-query"
import { getLocalDb } from "./db"
import { GoalsRepository } from "./goals"

const goalsRepository = (workspaceId: string) =>
  new GoalsRepository(getLocalDb(), { workspaceId })

const goalKeys = {
  all: (workspaceId: string) => ["local-db", workspaceId, "goals"] as const,
  list: (workspaceId: string) =>
    [...goalKeys.all(workspaceId), "list"] as const,
  detail: (workspaceId: string, id: string) =>
    [...goalKeys.all(workspaceId), "detail", id] as const,
}

const goalListQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: goalKeys.list(workspaceId),
    queryFn: () => goalsRepository(workspaceId).list(),
    networkMode: "always",
    staleTime: 0,
  })

const goalQuery = (workspaceId: string, id: string) =>
  queryOptions({
    queryKey: goalKeys.detail(workspaceId, id),
    queryFn: () => goalsRepository(workspaceId).byId(id),
    networkMode: "always",
    staleTime: 0,
  })

export { goalKeys, goalListQuery, goalQuery, goalsRepository }

import type { QueryClient } from "@tanstack/react-query"
import { isOpenStatus, type ActivityStatus } from "@knight-os/data/domain"
import type { ActivityRow, AreaRow } from "@knight-os/data/schema"
import { dataKeys } from "./keys"
import { patch, type Patch } from "./optimistic"
import type { ActivitySummary } from "./types"

type ActivityDetail = { activity: ActivityRow; area: AreaRow | null } | null
type AreaWithCount = AreaRow & { openCount: number }

// The newest copy of an activity any cached query holds, so a change can be worked out from it.
const cachedActivity = (
  queryClient: QueryClient,
  workspace: string,
  id: string
): ActivityRow | null => {
  const detail = queryClient.getQueryData<ActivityDetail>(
    dataKeys.activityDetail(workspace, id)
  )
  if (detail) return detail.activity
  for (const [, rows] of queryClient.getQueriesData<ActivityRow[]>({
    queryKey: dataKeys.activityLists(workspace),
  })) {
    const found = rows?.find((row) => row.id === id)
    if (found) return found
  }
  return null
}

const cachedSummary = (
  queryClient: QueryClient,
  workspace: string,
  id: string
): ActivitySummary | null => {
  const summary = queryClient.getQueryData<ActivitySummary | null>(
    dataKeys.activitySummary(workspace, id)
  )
  if (summary) return summary
  for (const [, rows] of queryClient.getQueriesData<ActivitySummary[]>({
    queryKey: dataKeys.subActivityLists(workspace),
  })) {
    const found = rows?.find((row) => row.id === id)
    if (found) return found
  }
  return null
}

const activityRowPatches = (
  workspace: string,
  id: string,
  change: (row: ActivityRow) => ActivityRow
): Patch[] => [
  patch<ActivityRow[]>(dataKeys.activityLists(workspace), (rows) =>
    rows.map((row) => (row.id === id ? change(row) : row))
  ),
  patch<ActivityDetail>(dataKeys.activityDetail(workspace, id), (detail) =>
    detail ? { ...detail, activity: change(detail.activity) } : detail
  ),
]

const activitySummaryPatches = (
  workspace: string,
  id: string,
  change: (summary: ActivitySummary) => ActivitySummary
): Patch[] => [
  patch<ActivitySummary | null>(
    dataKeys.activitySummary(workspace, id),
    (summary) => (summary ? change(summary) : summary)
  ),
  patch<ActivitySummary[]>(dataKeys.subActivityLists(workspace), (rows) =>
    rows.map((row) => (row.id === id ? change(row) : row))
  ),
]

const areaCountPatch = (
  workspace: string,
  deltas: Readonly<Record<string, number>>
): Patch =>
  patch<AreaWithCount[]>(dataKeys.areas(workspace), (areas) =>
    areas.map((area) => {
      const delta = deltas[area.id] ?? 0
      return delta === 0
        ? area
        : { ...area, openCount: Math.max(0, area.openCount + delta) }
    })
  )

// Only top-level-shaped activities count as open; generated steps never do.
const countsAsOpen = (row: Pick<ActivityRow, "status" | "generated">) =>
  row.generated === null && isOpenStatus(row.status)

const statusPatches = (
  queryClient: QueryClient,
  workspace: string,
  id: string,
  status: ActivityStatus
): Patch[] => {
  const before = cachedActivity(queryClient, workspace, id)
  const change = (row: ActivityRow): ActivityRow => ({
    ...row,
    status,
    reopenStatus: isOpenStatus(row.status) ? row.status : row.reopenStatus,
  })
  const wasOpen = before ? countsAsOpen(before) : false
  const isOpen = before ? countsAsOpen({ ...before, status }) : false
  return [
    ...activityRowPatches(workspace, id, change),
    ...activitySummaryPatches(workspace, id, (summary) => ({
      ...summary,
      status,
    })),
    ...(before && wasOpen !== isOpen
      ? [areaCountPatch(workspace, { [before.areaId]: isOpen ? 1 : -1 })]
      : []),
  ]
}

// Done comes back to the status it was reopened from; a summary alone doesn't know it.
const toggledStatus = (
  queryClient: QueryClient,
  workspace: string,
  id: string
): ActivityStatus | null => {
  const row = cachedActivity(queryClient, workspace, id)
  if (row) return row.status === "done" ? row.reopenStatus : "done"
  const summary = cachedSummary(queryClient, workspace, id)
  if (!summary) return null
  return summary.status === "done" ? "todo" : "done"
}

const toggleDonePatches = (
  queryClient: QueryClient,
  workspace: string,
  id: string
): Patch[] => {
  const status = toggledStatus(queryClient, workspace, id)
  return status === null
    ? []
    : statusPatches(queryClient, workspace, id, status)
}

const renamePatches = (workspace: string, id: string, title: string) => [
  ...activityRowPatches(workspace, id, (row) => ({ ...row, title })),
  ...activitySummaryPatches(workspace, id, (summary) => ({
    ...summary,
    title,
  })),
]

// Sub-activity lists hold every level, so the removed activity's own descendants go too.
const withoutSubtree = (rows: ActivitySummary[], id: string) => {
  const removed = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (row.parentId && removed.has(row.parentId) && !removed.has(row.id)) {
        removed.add(row.id)
        grew = true
      }
    }
  }
  return rows.filter((row) => !removed.has(row.id))
}

const removalPatches = (
  queryClient: QueryClient,
  workspace: string,
  id: string
): Patch[] => {
  const before = cachedActivity(queryClient, workspace, id)
  return [
    patch<ActivityRow[]>(dataKeys.activityLists(workspace), (rows) =>
      rows.filter((row) => row.id !== id)
    ),
    patch<ActivitySummary[]>(dataKeys.subActivityLists(workspace), (rows) =>
      withoutSubtree(rows, id)
    ),
    ...(before && countsAsOpen(before)
      ? [areaCountPatch(workspace, { [before.areaId]: -1 })]
      : []),
  ]
}

const moveToAreaPatches = (
  queryClient: QueryClient,
  workspace: string,
  id: string,
  areaId: string
): Patch[] => {
  const before = cachedActivity(queryClient, workspace, id)
  const areas = queryClient.getQueryData<AreaWithCount[]>(
    dataKeys.areas(workspace)
  )
  const area = areas?.find((row) => row.id === areaId) ?? null
  return [
    ...activityRowPatches(workspace, id, (row) => ({ ...row, areaId })),
    patch<ActivityDetail>(dataKeys.activityDetail(workspace, id), (detail) =>
      detail && area
        ? {
            ...detail,
            area: {
              id: area.id,
              workspaceId: area.workspaceId,
              key: area.key,
              name: area.name,
              color: area.color,
              createdAt: area.createdAt,
            },
          }
        : detail
    ),
    // A list scoped to the old area no longer shows it.
    patch<ActivityRow[]>(
      dataKeys.activityList(workspace, before?.areaId ?? ""),
      (rows) => rows.filter((row) => row.id !== id)
    ),
    ...(before && before.areaId !== areaId && countsAsOpen(before)
      ? [areaCountPatch(workspace, { [before.areaId]: -1, [areaId]: 1 })]
      : []),
  ]
}

export {
  activityRowPatches,
  activitySummaryPatches,
  areaCountPatch,
  cachedActivity,
  moveToAreaPatches,
  removalPatches,
  renamePatches,
  statusPatches,
  toggleDonePatches,
}
export type { ActivityDetail, AreaWithCount }

import { queryOptions } from "@tanstack/react-query"
import { resolveTypeFields, typeTree } from "@knight-os/data/domain"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"

type WorkspaceRef = {
  slug: string
  name: string
}

// Listing first means a workspace that already has its default area never writes on a refetch.
const listAreasEnsuringDefault = async (workspace: WorkspaceRef) => {
  const listed = await dataClient.areas.list.query({
    workspace: workspace.slug,
  })
  if (listed.length > 0) return listed
  await dataClient.areas.ensureDefault.mutate({
    workspace: workspace.slug,
    workspaceName: workspace.name,
  })
  return dataClient.areas.list.query({ workspace: workspace.slug })
}

const areasQuery = (workspace: WorkspaceRef) =>
  queryOptions({
    queryKey: dataKeys.areas(workspace.slug),
    queryFn: async () => {
      const [rows, counts] = await Promise.all([
        listAreasEnsuringDefault(workspace),
        dataClient.activities.openCountsByArea.query({
          workspace: workspace.slug,
        }),
      ])
      return rows.map((area) => ({ ...area, openCount: counts[area.id] ?? 0 }))
    },
  })

const activityListQuery = (workspace: string, areaId?: string) =>
  queryOptions({
    queryKey: dataKeys.activityList(workspace, areaId),
    queryFn: () => dataClient.activities.list.query({ workspace, areaId }),
  })

const activityQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.activityDetail(workspace, id),
    queryFn: () => dataClient.activities.detail.query({ workspace, id }),
  })

const activitySummaryQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.activitySummary(workspace, id),
    queryFn: () => dataClient.activities.summary.query({ workspace, id }),
  })

const activityTypesQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.typeList(workspace),
    queryFn: async () => {
      const [types, links, fields] = await Promise.all([
        dataClient.activityTypes.list.query({ workspace }),
        dataClient.activityTypes.fieldLinks.query({ workspace }),
        dataClient.activityFields.list.query({ workspace }),
      ])
      return typeTree(types).map((type) => ({
        ...type,
        fields: resolveTypeFields(types, links, fields, type.id),
      }))
    },
  })

const activityTypeQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.typeDetail(workspace, id),
    queryFn: () => dataClient.activityTypes.detail.query({ workspace, id }),
  })

const activityFieldLibraryQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.fieldLibrary(workspace),
    queryFn: () => dataClient.activityFields.list.query({ workspace }),
  })

// Counting values reads every activity, so only the settings pages ask for it.
const activityFieldsQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.fieldUsageList(workspace),
    queryFn: async () => {
      const [fields, usage] = await Promise.all([
        dataClient.activityFields.list.query({ workspace }),
        dataClient.activityFields.usage.query({ workspace }),
      ])
      return fields.map((field) => ({
        ...field,
        typeIds: usage[field.id]?.typeIds ?? [],
        valueCount: usage[field.id]?.valueCount ?? 0,
      }))
    },
  })

const activityFieldQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.fieldDetail(workspace, id),
    queryFn: async () => {
      const [field, usage] = await Promise.all([
        dataClient.activityFields.byId.query({ workspace, id }),
        dataClient.activityFields.usage.query({ workspace }),
      ])
      if (!field) return null
      return {
        field,
        typeIds: usage[id]?.typeIds ?? [],
        valueCount: usage[id]?.valueCount ?? 0,
      }
    },
  })

const optionValueCountQuery = (
  workspace: string,
  fieldId: string,
  optionId: string
) =>
  queryOptions({
    queryKey: dataKeys.optionValueCount(workspace, fieldId, optionId),
    queryFn: () =>
      dataClient.activityFields.optionValueCount.query({
        workspace,
        fieldId,
        optionId,
      }),
  })

const subActivitiesQuery = (workspace: string, parentId: string) =>
  queryOptions({
    queryKey: dataKeys.subActivities(workspace, parentId),
    queryFn: () =>
      dataClient.activities.subActivities.query({ workspace, parentId }),
  })

const parentCandidatesQuery = (workspace: string, id: string) =>
  queryOptions({
    queryKey: dataKeys.parentCandidates(workspace, id),
    queryFn: () =>
      dataClient.activities.parentCandidates.query({ workspace, id }),
  })

const routineQuery = (workspace: string, activityId: string) =>
  queryOptions({
    queryKey: dataKeys.routineState(workspace, activityId),
    queryFn: () => dataClient.routines.state.query({ workspace, activityId }),
  })

const activeRoutineQuery = (workspace: string) =>
  queryOptions({
    queryKey: dataKeys.activeRoutine(workspace),
    queryFn: () => dataClient.routines.active.query({ workspace }),
  })

export {
  activeRoutineQuery,
  activityFieldLibraryQuery,
  activityFieldQuery,
  activityFieldsQuery,
  activityListQuery,
  activityQuery,
  activitySummaryQuery,
  activityTypeQuery,
  activityTypesQuery,
  areasQuery,
  optionValueCountQuery,
  parentCandidatesQuery,
  routineQuery,
  subActivitiesQuery,
}
export type { WorkspaceRef }

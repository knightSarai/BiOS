import type { QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { now, parseUtc } from "@knight-os/core/datetime"
import {
  type ActivityStatus,
  type FieldKind,
  type StatusNames,
  type TimerConfig,
  type TypeColor,
} from "@knight-os/data/domain"
import type { ActivityFieldRow, ActivityTypeRow } from "@knight-os/data/schema"
import { getUserFacingErrorMessage } from "@/lib/errors"
import { dataClient } from "@/trpc/data-client"
import { dataKeys } from "./keys"
import { patch, useOptimisticMutation, type Patch } from "./optimistic"
import { rearmQuietly } from "./routine-sync"
import type { DataOutputs } from "./types"

type TypeField = ActivityFieldRow & { sourceTypeId: string }
type TypeListEntry = DataOutputs["activityTypes"]["list"][number] & {
  depth: number
  fields: TypeField[]
}
type TypeDetail = DataOutputs["activityTypes"]["detail"]
type FieldUsageEntry = ActivityFieldRow & {
  typeIds: string[]
  valueCount: number
}
type FieldDetail = {
  field: ActivityFieldRow
  typeIds: string[]
  valueCount: number
} | null

// Field and type changes show on activities, so activity queries refresh too.
const typeKeys = (workspace: string) => [
  dataKeys.types(workspace),
  dataKeys.fields(workspace),
  dataKeys.activities(workspace),
  dataKeys.routines(workspace),
]

const rearm = (workspace: string) => (queryClient: QueryClient) =>
  rearmQuietly(queryClient, workspace)

type TypeChanges = {
  name?: string
  color?: TypeColor
  icon?: string | null
  statusNames?: StatusNames
  timer?: TimerConfig | null
}

const typePatches = (
  workspace: string,
  id: string,
  change: (type: ActivityTypeRow) => ActivityTypeRow
): Patch[] => [
  patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) =>
    types.map((type) =>
      type.id === id ? { ...type, ...change(type), depth: type.depth } : type
    )
  ),
  patch<TypeDetail>(dataKeys.typeDetail(workspace, id), (detail) =>
    detail ? { ...detail, type: change(detail.type) } : detail
  ),
]

const fieldPatches = (
  workspace: string,
  id: string,
  change: (field: ActivityFieldRow) => ActivityFieldRow
): Patch[] => [
  patch<ActivityFieldRow[]>(dataKeys.fieldLibrary(workspace), (fields) =>
    fields.map((field) => (field.id === id ? change(field) : field))
  ),
  patch<FieldUsageEntry[]>(dataKeys.fieldUsageList(workspace), (fields) =>
    fields.map((field) =>
      field.id === id ? { ...field, ...change(field) } : field
    )
  ),
  patch<FieldDetail>(dataKeys.fieldDetail(workspace, id), (detail) =>
    detail ? { ...detail, field: change(detail.field) } : detail
  ),
  patch<TypeDetail>(dataKeys.typeDetails(workspace), (detail) =>
    detail
      ? {
          ...detail,
          fields: detail.fields.map((field) =>
            field.id === id
              ? { ...change(field), sourceTypeId: field.sourceTypeId }
              : field
          ),
        }
      : detail
  ),
  patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) =>
    types.map((type) => ({
      ...type,
      fields: type.fields.map((field) =>
        field.id === id
          ? { ...change(field), sourceTypeId: field.sourceTypeId }
          : field
      ),
    }))
  ),
]

const useCreateActivityType = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (type: {
      id: string
      name: string
      color: TypeColor
      parentId?: string | null
      icon?: string | null
    }) => dataClient.activityTypes.create.mutate({ workspace, ...type }),
    patches: (type) => [
      patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) => {
        const timestamp = parseUtc(now())
        const parentDepth =
          types.find((row) => row.id === type.parentId)?.depth ?? 0
        return [
          ...types,
          {
            id: type.id,
            workspaceId: "",
            parentId: type.parentId ?? null,
            name: type.name.trim(),
            color: type.color,
            icon: type.icon ?? null,
            statusNames: {},
            timer: null,
            createdAt: timestamp,
            updatedAt: timestamp,
            depth: parentDepth + 1,
            fields: [],
          },
        ]
      }),
    ],
    invalidates: () => typeKeys(workspace),
    onError: () => undefined,
  })

// A type's timer is the timer of every activity without its own, so a running routine
// catches up under the old one and re-arms from the new one.
const useUpdateActivityType = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, changes }: { id: string; changes: TypeChanges }) =>
      dataClient.activityTypes.update.mutate({ workspace, id, ...changes }),
    patches: ({ id, changes }) =>
      typePatches(workspace, id, (type) => ({
        ...type,
        name: changes.name?.trim() || type.name,
        color: changes.color ?? type.color,
        icon: changes.icon === undefined ? type.icon : changes.icon,
        statusNames: changes.statusNames ?? type.statusNames,
        timer: changes.timer === undefined ? type.timer : changes.timer,
      })),
    invalidates: () => typeKeys(workspace),
    afterSettled: rearm(workspace),
  })

const useRenameTypeStatus = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({
      id,
      status,
      name,
    }: {
      id: string
      status: ActivityStatus
      name: string
    }) =>
      dataClient.activityTypes.renameStatus.mutate({
        workspace,
        id,
        status,
        name,
      }),
    patches: ({ id, status, name }) =>
      typePatches(workspace, id, (type) => ({
        ...type,
        statusNames: { ...type.statusNames, [status]: name },
      })),
    invalidates: () => typeKeys(workspace),
  })

// Its activities lose its timer, so a running routine catches up and re-arms, as on a timer edit.
const useDeleteActivityType = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (id: string) =>
      dataClient.activityTypes.delete.mutate({ workspace, id }),
    patches: (id) => [
      patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) =>
        types.filter((type) => type.id !== id)
      ),
    ],
    onSuccess: (_, id, queryClient) =>
      queryClient.removeQueries({
        queryKey: dataKeys.typeDetail(workspace, id),
      }),
    invalidates: () => typeKeys(workspace),
    afterSettled: rearm(workspace),
  })

const useSetTypeParent = (
  workspace: string,
  onError?: (error: Error) => void
) =>
  useOptimisticMutation({
    mutationFn: ({ id, parentId }: { id: string; parentId: string | null }) =>
      dataClient.activityTypes.setParent.mutate({ workspace, id, parentId }),
    patches: ({ id, parentId }) =>
      typePatches(workspace, id, (type) => ({ ...type, parentId })),
    invalidates: () => typeKeys(workspace),
    onError,
  })

const newFieldRow = (field: {
  id: string
  name: string
  kind: FieldKind
}): ActivityFieldRow => {
  const timestamp = parseUtc(now())
  return {
    id: field.id,
    workspaceId: "",
    name: field.name.trim(),
    kind: field.kind,
    options: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

const addFieldPatches = (
  workspace: string,
  row: ActivityFieldRow,
  typeId: string | null
): Patch[] => [
  patch<ActivityFieldRow[]>(dataKeys.fieldLibrary(workspace), (fields) => [
    ...fields,
    row,
  ]),
  patch<FieldUsageEntry[]>(dataKeys.fieldUsageList(workspace), (fields) => [
    ...fields,
    { ...row, typeIds: typeId ? [typeId] : [], valueCount: 0 },
  ]),
  ...(typeId ? linkPatches(workspace, typeId, row) : []),
]

const linkPatches = (
  workspace: string,
  typeId: string,
  row: ActivityFieldRow
): Patch[] => [
  patch<TypeDetail>(dataKeys.typeDetail(workspace, typeId), (detail) =>
    detail && !detail.ownFieldIds.includes(row.id)
      ? {
          ...detail,
          fields: [...detail.fields, { ...row, sourceTypeId: typeId }],
          ownFieldIds: [...detail.ownFieldIds, row.id],
        }
      : detail
  ),
  patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) =>
    types.map((type) =>
      type.id === typeId && !type.fields.some((field) => field.id === row.id)
        ? {
            ...type,
            fields: [...type.fields, { ...row, sourceTypeId: typeId }],
          }
        : type
    )
  ),
]

const useCreateField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (field: { id: string; name: string; kind: FieldKind }) =>
      dataClient.activityFields.create.mutate({ workspace, ...field }),
    patches: (field) => addFieldPatches(workspace, newFieldRow(field), null),
    invalidates: () => typeKeys(workspace),
    onError: () => undefined,
  })

const useAddTypeField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (field: {
      id: string
      typeId: string
      name: string
      kind: FieldKind
    }) => dataClient.activityFields.addToType.mutate({ workspace, ...field }),
    patches: (field) =>
      addFieldPatches(workspace, newFieldRow(field), field.typeId),
    invalidates: () => typeKeys(workspace),
    onError: () => undefined,
  })

const cachedField = (
  queryClient: QueryClient,
  workspace: string,
  fieldId: string
) =>
  queryClient
    .getQueryData<ActivityFieldRow[]>(dataKeys.fieldLibrary(workspace))
    ?.find((field) => field.id === fieldId) ?? null

const useLinkTypeField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ typeId, fieldId }: { typeId: string; fieldId: string }) =>
      dataClient.activityFields.linkToType.mutate({
        workspace,
        typeId,
        fieldId,
      }),
    patches: ({ typeId, fieldId }, queryClient) => {
      const row = cachedField(queryClient, workspace, fieldId)
      return row ? linkPatches(workspace, typeId, row) : []
    },
    invalidates: () => typeKeys(workspace),
    onError: () => toast.error("Couldn't add the field."),
  })

const useUnlinkTypeField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ typeId, fieldId }: { typeId: string; fieldId: string }) =>
      dataClient.activityFields.unlinkFromType.mutate({
        workspace,
        typeId,
        fieldId,
      }),
    patches: ({ typeId, fieldId }) => [
      patch<TypeDetail>(dataKeys.typeDetail(workspace, typeId), (detail) =>
        detail
          ? {
              ...detail,
              fields: detail.fields.filter((field) => field.id !== fieldId),
              ownFieldIds: detail.ownFieldIds.filter((id) => id !== fieldId),
            }
          : detail
      ),
    ],
    invalidates: () => typeKeys(workspace),
  })

const useRenameField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      dataClient.activityFields.rename.mutate({ workspace, fieldId: id, name }),
    patches: ({ id, name }) =>
      fieldPatches(workspace, id, (field) => ({
        ...field,
        name: name.trim() || field.name,
      })),
    invalidates: () => typeKeys(workspace),
    onError: (error) => toast.error(getUserFacingErrorMessage(error)),
  })

type OptionChange =
  | { action: "add"; fieldId: string; optionId: string; label: string }
  | { action: "rename"; fieldId: string; optionId: string; label: string }
  | { action: "remove"; fieldId: string; optionId: string }

const sendOptionChange = (workspace: string, change: OptionChange) => {
  switch (change.action) {
    case "add":
      return dataClient.activityFields.addOption.mutate({
        workspace,
        fieldId: change.fieldId,
        id: change.optionId,
        label: change.label,
      })
    case "rename":
      return dataClient.activityFields.renameOption.mutate({
        workspace,
        fieldId: change.fieldId,
        optionId: change.optionId,
        label: change.label,
      })
    case "remove":
      return dataClient.activityFields.removeOption.mutate({
        workspace,
        fieldId: change.fieldId,
        optionId: change.optionId,
      })
  }
}

const withOptionChange = (
  field: ActivityFieldRow,
  change: OptionChange
): ActivityFieldRow => {
  switch (change.action) {
    case "add":
      return {
        ...field,
        options: [
          ...field.options,
          { id: change.optionId, label: change.label.trim() },
        ],
      }
    case "rename":
      return {
        ...field,
        options: field.options.map((option) =>
          option.id === change.optionId
            ? { ...option, label: change.label.trim() }
            : option
        ),
      }
    case "remove":
      return {
        ...field,
        options: field.options.filter(
          (option) => option.id !== change.optionId
        ),
      }
  }
}

const useChangeFieldOption = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (change: OptionChange) => sendOptionChange(workspace, change),
    patches: (change) =>
      fieldPatches(workspace, change.fieldId, (field) =>
        withOptionChange(field, change)
      ),
    invalidates: () => typeKeys(workspace),
  })

const useDeleteField = (workspace: string) =>
  useOptimisticMutation({
    mutationFn: (id: string) =>
      dataClient.activityFields.delete.mutate({ workspace, fieldId: id }),
    patches: (id) => [
      patch<ActivityFieldRow[]>(dataKeys.fieldLibrary(workspace), (fields) =>
        fields.filter((field) => field.id !== id)
      ),
      patch<FieldUsageEntry[]>(dataKeys.fieldUsageList(workspace), (fields) =>
        fields.filter((field) => field.id !== id)
      ),
      patch<TypeListEntry[]>(dataKeys.typeList(workspace), (types) =>
        types.map((type) => ({
          ...type,
          fields: type.fields.filter((field) => field.id !== id),
        }))
      ),
    ],
    onSuccess: (_, id, queryClient) =>
      queryClient.removeQueries({
        queryKey: dataKeys.fieldDetail(workspace, id),
      }),
    invalidates: () => typeKeys(workspace),
  })

export {
  useAddTypeField,
  useChangeFieldOption,
  useCreateActivityType,
  useCreateField,
  useDeleteActivityType,
  useDeleteField,
  useLinkTypeField,
  useRenameField,
  useRenameTypeStatus,
  useSetTypeParent,
  useUnlinkTypeField,
  useUpdateActivityType,
}
export type { OptionChange, TypeChanges }

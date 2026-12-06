import type { ActivityStatus } from "@/activities/status"

type ActivityChipSummary = {
  key: string
  title: string
  status: ActivityStatus
  details: string
}

type ActivityDraft = {
  activityId: string
  title: string
  status: ActivityStatus
  blockId: string | null
}

type ActivityBridge = {
  observe: (
    activityId: string,
    onChange: (summary: ActivityChipSummary | null | undefined) => void
  ) => () => void
  toggleDone: (activityId: string) => void
  open: (activityId: string) => void
  // Null where new activities have nowhere to go yet, such as a body drafted before its own
  // activity exists.
  create: ((drafts: ActivityDraft[]) => void) | null
  discard: (activityIds: string[]) => void
  restore: (activityIds: string[]) => void
}

export type { ActivityBridge, ActivityChipSummary, ActivityDraft }

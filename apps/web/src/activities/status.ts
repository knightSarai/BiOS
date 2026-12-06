import type { ActivityStatus } from "@knight-os/data/domain"

const statusIcons: Record<
  ActivityStatus,
  { color: string; dash: string; pie: string; check: boolean; cross: boolean }
> = {
  backlog: {
    color: "var(--color-muted-foreground)",
    dash: "2 2.2",
    pie: "0 19",
    check: false,
    cross: false,
  },
  todo: {
    color: "var(--color-foreground)",
    dash: "none",
    pie: "0 19",
    check: false,
    cross: false,
  },
  progress: {
    color: "var(--color-warning-text)",
    dash: "none",
    pie: "9.4 19",
    check: false,
    cross: false,
  },
  done: {
    color: "var(--color-accent-text)",
    dash: "none",
    pie: "19 19",
    check: true,
    cross: false,
  },
  canceled: {
    color: "var(--color-muted-foreground)",
    dash: "none",
    pie: "0 19",
    check: false,
    cross: true,
  },
}

export {
  ACTIVITY_STATUSES,
  activityStatusSchema,
  isOpenStatus,
  statusLabels,
} from "@knight-os/data/domain"
export { statusIcons }
export type { ActivityStatus } from "@knight-os/data/domain"

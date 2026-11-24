import { atom } from "jotai"
import type { GoalStatus } from "./status"

const collapsedGoalGroupsAtom = atom<GoalStatus[]>(["achieved", "dropped"])

// The goal "New goal" just made, so its title takes focus once.
const newGoalAtom = atom<string | null>(null)

export { collapsedGoalGroupsAtom, newGoalAtom }

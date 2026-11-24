import { now, parseUtc } from "@knight-os/server/core"
import type { GoalStatus } from "@/goals/status"
import type { GoalRow, LocalDb } from "./db"

type GoalsContext = {
  workspaceId: string
}

type DeletedGoal = {
  row: GoalRow
  activityIds: string[]
}

class GoalsRepository {
  constructor(
    private readonly db: LocalDb,
    private readonly ctx: GoalsContext
  ) {}

  private scoped(id: string) {
    return this.db.goals
      .where("id")
      .equals(id)
      .filter((row) => row.workspaceId === this.ctx.workspaceId)
  }

  list() {
    return this.db.goals
      .where("[workspaceId+updatedAt]")
      .between([this.ctx.workspaceId, ""], [this.ctx.workspaceId, "￿"])
      .reverse()
      .toArray()
  }

  async byId(id: string) {
    const row = await this.db.goals.get(id)
    return row?.workspaceId === this.ctx.workspaceId ? row : null
  }

  async create(title: string) {
    const timestamp = parseUtc(now())
    const id = crypto.randomUUID()
    await this.db.goals.add({
      id,
      workspaceId: this.ctx.workspaceId,
      title: title.trim(),
      status: "one-day",
      targetMonth: null,
      icon: null,
      description: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    return id
  }

  async saveTitle(id: string, title: string) {
    await this.scoped(id).modify({ title, updatedAt: parseUtc(now()) })
  }

  async setDescription(id: string, description: string | null) {
    await this.scoped(id).modify({ description, updatedAt: parseUtc(now()) })
  }

  async setStatus(id: string, status: GoalStatus) {
    await this.scoped(id).modify({ status, updatedAt: parseUtc(now()) })
  }

  async setTargetMonth(id: string, targetMonth: string | null) {
    await this.scoped(id).modify({ targetMonth, updatedAt: parseUtc(now()) })
  }

  async setIcon(id: string, icon: string | null) {
    await this.scoped(id).modify({ icon, updatedAt: parseUtc(now()) })
  }

  delete(id: string) {
    return this.db.transaction(
      "rw",
      [this.db.goals, this.db.activities],
      async (): Promise<DeletedGoal | null> => {
        const row = await this.byId(id)
        if (!row) return null
        const activityIds = await this.db.activities
          .where("goalId")
          .equals(id)
          .primaryKeys()
        await this.db.activities
          .where("goalId")
          .equals(id)
          .modify({ goalId: null })
        await this.db.goals.delete(id)
        return { row, activityIds }
      }
    )
  }

  async restore(snapshot: DeletedGoal) {
    if (snapshot.row.workspaceId !== this.ctx.workspaceId) return false
    return this.db.transaction(
      "rw",
      [this.db.goals, this.db.activities],
      async () => {
        if (await this.byId(snapshot.row.id)) return false
        await this.db.goals.add(snapshot.row)
        await this.db.activities
          .where("id")
          .anyOf(snapshot.activityIds)
          .modify({ goalId: snapshot.row.id })
        return true
      }
    )
  }
}

export { GoalsRepository }
export type { DeletedGoal, GoalsContext }

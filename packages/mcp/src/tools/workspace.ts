import { z } from "zod"
import {
  createArea,
  createGoal,
  getEntityDocuments,
  getOpenCountsByArea,
  goalStatusSchema,
  hydrateActivities,
  isOpenGoal,
  saveGoalTitle,
  setGoalDescription,
  setGoalIcon,
  setGoalStatus,
  setGoalTargetMonth,
  updateArea,
  type AreaRow,
  type GoalRow,
} from "@knight-os/data"
import { atomically, timezoneOf, type McpServerContext } from "../context"
import type { ToolRegistrar } from "../define-tool"
import { McpToolError } from "../errors"
import { activitySummary, listItem, loadDirectory, paginate, project, urls } from "../format"
import { assertAllAreas, assertGoalsAllowed, isAllAreas, isAreaAllowed, loadNotebookScope } from "../policy"
import { listAllowedAreas, loadSchemaLookups, resolveArea, resolveGoal, todayIn } from "../resolvers"
import { areaRef, colorInputSchema, goalRef, nonEmpty, pageShape, projectionShape, toColor } from "../shapes"
import { activeTimerSummary } from "./timers"

const areaOut = (ctx: McpServerContext, area: AreaRow, openCounts: Record<string, number>) => ({
  id: area.id,
  key: area.key,
  name: area.name,
  color: area.color,
  openActivities: openCounts[area.id] ?? 0,
  url: urls.area(ctx, area.id),
})

export const goalOut = (ctx: McpServerContext, goal: GoalRow) => ({
  id: goal.id,
  title: goal.title,
  status: goal.status,
  targetMonth: goal.targetMonth,
  icon: goal.icon,
  description: goal.description,
  updatedAt: goal.updatedAt,
  url: urls.goal(ctx, goal.id),
})

const scopeOut = (ctx: McpServerContext, areas: readonly AreaRow[]) => ({
  permission: ctx.scope.permission,
  areas: isAllAreas(ctx.scope)
    ? "all"
    : areas.map((area) => ({ id: area.id, key: area.key, name: area.name })),
  includeGoals: ctx.scope.includeGoals,
  includeDailyNotes: ctx.scope.includeDailyNotes,
  includeNotebook: ctx.scope.includeNotebook,
  manageSchema: ctx.scope.manageSchema,
})

const typeOverview = async (ctx: McpServerContext) => {
  const lookups = await loadSchemaLookups(ctx)
  return lookups.types.map((type) => ({
    id: type.id,
    name: type.name,
    parentId: type.parentId,
    fields: lookups.fieldsOfType(type.id).map((field) => field.name),
  }))
}

const goalsWithIds = async (ctx: McpServerContext) =>
  (await ctx.useCaseContext.repos.goals.list()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

export const registerWorkspaceTools = (register: ToolRegistrar) => {
  register({
    name: "get_workspace_overview",
    title: "Get workspace overview",
    description:
      "Orientation in one call: user, workspace, token scope, areas with open counts, activity types with fields, the active timer, open goals.",
    access: "read",
    domain: "workspace",
    input: {},
    run: async (_args, ctx) => {
      const [areas, counts, types, timer] = await Promise.all([
        listAllowedAreas(ctx),
        getOpenCountsByArea(ctx.useCaseContext),
        typeOverview(ctx),
        activeTimerSummary(ctx),
      ])
      const goals = ctx.scope.includeGoals
        ? (await goalsWithIds(ctx))
            .filter((goal) => isOpenGoal(goal.status))
            .map((goal) => ({ id: goal.id, title: goal.title, status: goal.status, targetMonth: goal.targetMonth }))
        : undefined
      return {
        user: { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email },
        workspace: { ...ctx.workspace, timezone: timezoneOf(ctx), today: todayIn(ctx) },
        role: ctx.role,
        scope: scopeOut(ctx, areas),
        areas: areas.map((area) => areaOut(ctx, area, counts)),
        activityTypes: types,
        activeTimer: timer,
        goals,
      }
    },
  })

  register({
    name: "save_area",
    title: "Save area",
    description:
      "Create (name, 2-5 letter key, color) or update an area (name, color).",
    access: "write",
    domain: "areas",
    available: (ctx) => isAllAreas(ctx.scope),
    input: {
      area: areaRef.optional(),
      name: nonEmpty.optional(),
      key: z.string().trim().optional().describe("2-5 letters, like FIT."),
      color: colorInputSchema.optional(),
    },
    run: async (args, ctx) => {
      assertAllAreas(ctx.scope)
      const counts = await getOpenCountsByArea(ctx.useCaseContext)
      if (args.area) {
        const area = await resolveArea(ctx, args.area)
        const updated = await updateArea(ctx.useCaseContext, {
          id: area.id,
          name: args.name,
          color: args.color === undefined ? undefined : toColor(args.color),
        })
        return { area: updated ? areaOut(ctx, updated, counts) : null }
      }
      if (!args.name || !args.key) {
        throw new McpToolError("INVALID_ARGUMENTS", "A new area needs a name and a key.", {
          nextStep: "Pass name and a 2-5 letter key (suggest one from the name and confirm with the user).",
        })
      }
      const created = await createArea(ctx.useCaseContext, {
        name: args.name,
        key: args.key,
        color: toColor(args.color ?? "chart-1"),
      })
      return { area: areaOut(ctx, created, counts) }
    },
  })

  register({
    name: "list_goals",
    title: "List goals",
    description:
      "Goals, newest first, by status or title query.",
    access: "read",
    domain: "goals",
    available: (ctx) => ctx.scope.includeGoals,
    input: {
      status: z.union([goalStatusSchema, z.array(goalStatusSchema)]).optional(),
      query: z.string().optional(),
      ...projectionShape,
      ...pageShape,
    },
    run: async (args, ctx) => {
      assertGoalsAllowed(ctx.scope)
      const statuses = args.status === undefined ? null : [args.status].flat()
      const query = args.query?.trim().toLowerCase()
      const goals = (await goalsWithIds(ctx)).filter(
        (goal) =>
          (statuses === null || statuses.includes(goal.status)) &&
          (!query || goal.title.toLowerCase().includes(query))
      )
      const page = paginate(goals, args)
      return { ...page, items: page.items.map((goal) => listItem(goalOut(ctx, goal), args.fields, ["url"])) }
    },
  })

  register({
    name: "get_goal",
    title: "Get goal",
    description:
      "A goal with its activities in reach and attached documents.",
    access: "read",
    domain: "goals",
    available: (ctx) => ctx.scope.includeGoals,
    input: { goal: goalRef, includeDone: z.boolean().optional() },
    run: async (args, ctx) => {
      const goal = await resolveGoal(ctx, args.goal)
      const directory = await loadDirectory(ctx, await loadSchemaLookups(ctx))
      const rows = (await ctx.useCaseContext.repos.activities.list()).filter(
        (row) =>
          row.goalId === goal.id &&
          row.parentId === null &&
          isAreaAllowed(ctx.scope, row.areaId) &&
          (args.includeDone || (row.status !== "done" && row.status !== "canceled"))
      )
      const activities = await hydrateActivities(ctx.useCaseContext.repos, rows)
      const documents = await getEntityDocuments(ctx.useCaseContext, {
        owner: { kind: "goal", id: goal.id },
      })
      const notebook = await loadNotebookScope(ctx)
      const visible = []
      for (const document of [...documents.inFolder, ...documents.attached]) {
        if (await notebook.canSeeDocument(document)) {
          visible.push({ id: document.id, title: document.title, url: urls.document(ctx, document.id) })
        }
      }
      return {
        goal: goalOut(ctx, goal),
        activities: activities.map((row) =>
          project(activitySummary(ctx, directory, row), ["title", "status", "area", "dueDate"])
        ),
        documents: visible,
      }
    },
  })

  register({
    name: "save_goal",
    title: "Save goal",
    description:
      "Create (title) or update a goal: title, status, targetMonth YYYY-MM, icon, description. null clears.",
    access: "write",
    domain: "goals",
    available: (ctx) => ctx.scope.includeGoals,
    input: {
      goal: goalRef.optional(),
      title: nonEmpty.optional(),
      status: goalStatusSchema.optional(),
      targetMonth: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
    },
    run: async (args, ctx) => {
      assertGoalsAllowed(ctx.scope)
      return atomically(ctx, async (tctx) => {
        const uc = tctx.useCaseContext
        let id: string
        if (args.goal) {
          id = (await resolveGoal(tctx, args.goal)).id
          if (args.title !== undefined) await saveGoalTitle(uc, { id, title: args.title })
        } else {
          if (!args.title) {
            throw new McpToolError("INVALID_ARGUMENTS", "A new goal needs a title.")
          }
          id = (await createGoal(uc, { title: args.title })).id
        }
        if (args.status !== undefined) await setGoalStatus(uc, { id, status: args.status })
        if (args.targetMonth !== undefined) {
          await setGoalTargetMonth(uc, { id, targetMonth: args.targetMonth })
        }
        if (args.icon !== undefined) await setGoalIcon(uc, { id, icon: args.icon })
        if (args.description !== undefined) {
          await setGoalDescription(uc, { id, description: args.description })
        }
        const saved = await uc.repos.goals.byId(id)
        return { goal: saved ? goalOut(tctx, saved) : null }
      })
    },
  })
}

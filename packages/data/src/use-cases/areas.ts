import { now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { AREA_KEY_PATTERN, DEFAULT_AREA_ID, defaultAreaKey, type AreaColor } from "../domain/areas"
import type { AreaChanges } from "../repositories"
import { deletionKey, uuidV7 } from "../schema/helpers"
import type { UseCaseContext } from "./context"
import { syncEntityFolderInTx } from "./entity-folders"
import { AreaKeyTakenError, IdTakenError } from "./errors"

const DEFAULT_AREA_NAME = "General"

const requireName = (name: string) => {
  const trimmed = name.trim()
  if (trimmed === "") throw new BadRequestError("Give the area a name.")
  return trimmed
}

const normalizeKey = (key: string) => {
  const normalized = key.trim().toUpperCase()
  if (!AREA_KEY_PATTERN.test(normalized)) {
    throw new BadRequestError("An area key is 2 to 5 letters.")
  }
  return normalized
}

export const listAreas = (ctx: UseCaseContext) => ctx.repos.areas.list()

export const getArea = (ctx: UseCaseContext, input: { id: string }) =>
  ctx.repos.areas.byId(input.id)

export const ensureDefaultArea = (
  ctx: UseCaseContext,
  input: { workspaceName: string }
) =>
  ctx.withTransaction(async (repos) => {
    const active = await repos.areas.byId(DEFAULT_AREA_ID)
    if (active) return active

    const deleted = await repos.areas.byIdIncludingDeleted(DEFAULT_AREA_ID)
    if (deleted) {
      await repos.deletions.unmark(deletionKey("area", DEFAULT_AREA_ID))
      return deleted
    }

    await repos.areas.insertIfMissing({
      id: DEFAULT_AREA_ID,
      workspaceId: ctx.workspaceId,
      key: defaultAreaKey(input.workspaceName),
      name: input.workspaceName.trim() || DEFAULT_AREA_NAME,
      color: "chart-1",
      createdAt: parseUtc(now()),
    })
    await repos.deletions.unmark(deletionKey("area", DEFAULT_AREA_ID))
    const created = await repos.areas.byId(DEFAULT_AREA_ID)
    if (!created) throw new IdTakenError(DEFAULT_AREA_ID)
    return created
  })

export const createArea = (
  ctx: UseCaseContext,
  input: { id?: string; name: string; key: string; color: AreaColor }
) => {
  const key = normalizeKey(input.key)
  const name = requireName(input.name)
  const id = input.id ?? uuidV7()

  return ctx.withTransaction(async (repos) => {
    if (await repos.areas.byKey(key)) throw new AreaKeyTakenError(key)
    if (await repos.areas.byIdIncludingDeleted(id)) throw new IdTakenError(id)

    return repos.areas.insert({
      id,
      workspaceId: ctx.workspaceId,
      key,
      name,
      color: input.color,
      createdAt: parseUtc(now()),
    })
  })
}

export const updateArea = (
  ctx: UseCaseContext,
  input: { id: string; name?: string; color?: AreaColor }
) => {
  const changes: AreaChanges = {
    ...(input.name === undefined ? {} : { name: requireName(input.name) }),
    ...(input.color === undefined ? {} : { color: input.color }),
  }
  if (Object.keys(changes).length === 0) return ctx.repos.areas.byId(input.id)
  return ctx.withTransaction(async (repos) => {
    const area = await repos.areas.update(input.id, changes)
    if (area && changes.name !== undefined) {
      await syncEntityFolderInTx(repos, { kind: "area", id: input.id })
    }
    return area
  })
}

import { BadRequestError } from "@knight-os/core/errors"
import { resolveTypeFields } from "../domain/type-tree"
import type { Repos } from "../repositories"

export const requireName = (name: string, what: "type" | "field") => {
  const trimmed = name.trim()
  if (!trimmed) throw new BadRequestError(`A ${what} needs a name.`)
  return trimmed
}

// Inherited fields first, root type down, then the type's own.
export const resolveFieldsOfType = async (repos: Repos, typeId: string) => {
  const [types, links, fields] = await Promise.all([
    repos.activityTypes.list(),
    repos.activityTypeFields.list(),
    repos.activityFields.list(),
  ])
  return resolveTypeFields(types, links, fields, typeId)
}

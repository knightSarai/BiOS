import { getTableName, sql, type SQL } from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import { deletions } from "../schema/deletions"
import type { DeletionKind } from "../schema/helpers"

export const MAX_TREE_DEPTH = 64

const keyPrefix = (kind: DeletionKind) => `${kind}:`

export const isNotDeleted = (
  kind: DeletionKind,
  id: SQLiteColumn | SQL,
  workspaceId: string
): SQL =>
  sql`not exists (select 1 from ${deletions} where ${deletions.ownerKey} = ${keyPrefix(kind)} || ${id} and ${deletions.workspaceId} = ${workspaceId})`

export type TreeOwner = {
  kind: DeletionKind
  table: SQLiteTable
  id: SQLiteColumn
  parentId: SQLiteColumn
  workspaceIdColumn: SQLiteColumn
  workspaceId: string
  // The row the walk starts from; defaults to `id`, the row being filtered.
  start?: SQLiteColumn | SQL
}

export const hasNoDeletedAncestor = ({
  kind,
  table,
  id,
  parentId,
  workspaceIdColumn,
  workspaceId,
  start = id,
}: TreeOwner): SQL => {
  const source = sql.identifier(getTableName(table))
  const idName = sql.identifier(id.name)
  const parentName = sql.identifier(parentId.name)
  const workspaceName = sql.identifier(workspaceIdColumn.name)

  return sql`not exists (
    with recursive "ancestors"("id", "parent_id", "depth") as (
      select "self".${idName}, "self".${parentName}, 0
      from ${source} as "self"
      where "self".${idName} = ${start} and "self".${workspaceName} = ${workspaceId}
      union all
      select "parent".${idName}, "parent".${parentName}, "ancestors"."depth" + 1
      from ${source} as "parent"
      join "ancestors" on "parent".${idName} = "ancestors"."parent_id"
      where "parent".${workspaceName} = ${workspaceId} and "ancestors"."depth" < ${sql.raw(String(MAX_TREE_DEPTH))}
    )
    select 1 from "ancestors"
    join ${deletions} on ${deletions.ownerKey} = ${keyPrefix(kind)} || "ancestors"."id" and ${deletions.workspaceId} = ${workspaceId}
  )`
}

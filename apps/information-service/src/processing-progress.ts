import type { DatabaseSync } from "node:sqlite"

type Target = { sourceKey: string; itemId: string }
type Scope = {
  sourceKeys: readonly string[]
  historySince: string
  cutoffAt: string
  targets?: readonly Target[]
}
export type ProgressRow = Target & { status: string; read: boolean | null; material: string | null }

const readSql = `CASE WHEN e.id IS NOT NULL AND p.item_id<>'' AND p.item_id NOT GLOB '*[^0-9]*'
  AND (p.source_key GLOB 'feed/*' OR p.source_key GLOB 'list/*' OR p.source_key GLOB 'inbox/*') THEN
 (SELECT json_array(i.read_state) FROM content_read_checks c JOIN content_tag_items i USING(owner_id,source_key,item_id)
  WHERE c.owner_id=? AND c.item_id=p.item_id AND c.checked_at>0
  AND (c.source_key LIKE 'inbox/%')=(p.source_key GLOB 'inbox/*') ORDER BY c.sync_id DESC,c.checked_at DESC LIMIT 1)
 END`
const projection = `p.source_key,p.item_id,p.status,
  CASE WHEN e.id IS NULL THEN NULL WHEN json_type(e.body,'$.read') IN ('true','false') THEN json_extract(e.body,'$.read') ELSE NULL END as stored_read,
  ${readSql} AS official_read,m.status AS material`
const joins = `LEFT JOIN entries e ON e.source_key=p.source_key AND e.id=p.item_id
  LEFT JOIN processing_material_state m ON m.source_key=p.source_key AND m.item_id=p.item_id AND m.content_version=p.content_version`
function rows(db: DatabaseSync, sql: string, params: string[]): ProgressRow[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => {
      const state =
        typeof row.official_read === "string"
          ? (JSON.parse(row.official_read) as [number | null])[0]
          : row.stored_read
      return {
        sourceKey: String(row.source_key),
        itemId: String(row.item_id),
        status: String(row.status),
        read: state === null ? null : state === 1,
        material: row.material === null ? null : String(row.material),
      }
    })
}
export function progressScope(db: DatabaseSync, owner: string, scope: Scope): ProgressRow[] {
  const restricted =
    scope.targets === undefined
      ? ""
      : "AND (p.source_key,p.item_id) IN (SELECT json_extract(value,'$.sourceKey'),json_extract(value,'$.itemId') FROM json_each(?))"
  return rows(
    db,
    `SELECT ${projection} FROM processing_inputs p ${joins}
    WHERE p.current=1 AND p.status IN ('pending','running','failed') AND p.source_key IN (SELECT value FROM json_each(?))
    AND julianday(json_extract(p.body,'$.publishedAt')) BETWEEN julianday(?) AND julianday(?) ${restricted} ORDER BY p.seq`,
    [
      owner,
      JSON.stringify(scope.sourceKeys),
      scope.historySince,
      scope.cutoffAt,
      ...(scope.targets === undefined ? [] : [JSON.stringify(scope.targets)]),
    ],
  )
}
export function progressTargets(
  db: DatabaseSync,
  owner: string,
  targets: readonly Target[],
): ProgressRow[] {
  if (!targets.length) return []
  return rows(
    db,
    `WITH targets AS (SELECT json_extract(value,'$.sourceKey') AS source_key,json_extract(value,'$.itemId') AS item_id FROM json_each(?))
    SELECT ${projection} FROM targets t JOIN processing_inputs p ON p.seq=(
       SELECT seq FROM processing_inputs WHERE source_key=t.source_key AND item_id=t.item_id AND current=1 ORDER BY seq DESC LIMIT 1)
    ${joins}`,
    [JSON.stringify(targets), owner],
  )
}

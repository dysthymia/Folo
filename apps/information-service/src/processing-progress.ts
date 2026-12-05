import type { DatabaseSync } from "node:sqlite"

type Target = { sourceKey: string; itemId: string }
type Scope = {
  sourceKeys: readonly string[]
  historySince: string
  cutoffAt: string
  targets?: readonly Target[]
}
export type ProgressRow = Target & { status: string; read: boolean | null; material: string | null }

// 进度按条目找读态。到期扫描索引会使相关子查询对每个条目遍历同一账号的核对记录。
const readSql = `CASE WHEN e.id IS NOT NULL AND p.item_id<>'' AND p.item_id NOT GLOB '*[^0-9]*'
  AND (p.source_key GLOB 'feed/*' OR p.source_key GLOB 'list/*' OR p.source_key GLOB 'inbox/*') THEN
 (SELECT json_array(i.read_state) FROM content_read_checks c INDEXED BY content_read_identity
  JOIN content_tag_items i USING(owner_id,source_key,item_id)
  WHERE c.owner_id=? AND c.item_id=p.item_id AND c.checked_at>0
  AND (c.source_key LIKE 'inbox/%')=(p.source_key GLOB 'inbox/*')
  ORDER BY c.sync_id DESC,c.checked_at DESC,c.source_key LIMIT 1)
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
  const { targets } = scope
  if (!scope.sourceKeys.length || targets?.length === 0) return []
  // 精确批次从去重后的目标按身份索引查找，仍按原来源、状态和发布时间过滤。
  const targetList = targets
    ? `WITH targets AS (
        SELECT DISTINCT CAST(json_extract(value,'$.sourceKey') AS TEXT) AS source_key,
                        CAST(json_extract(value,'$.itemId') AS TEXT) AS item_id FROM json_each(?)
      )`
    : ""
  const from = targets
    ? `targets t CROSS JOIN processing_inputs p INDEXED BY processing_input_identity
      ON p.source_key=t.source_key AND p.item_id=t.item_id`
    : "processing_inputs p"
  return rows(
    db,
    `${targetList} SELECT ${projection} FROM ${from} ${joins}
    WHERE p.current=1 AND p.status IN ('pending','running','failed') AND p.source_key IN (SELECT value FROM json_each(?))
    AND julianday(json_extract(p.body,'$.publishedAt')) BETWEEN julianday(?) AND julianday(?) ORDER BY p.seq`,
    [
      ...(targets ? [JSON.stringify(targets)] : []),
      owner,
      JSON.stringify(scope.sourceKeys),
      scope.historySince,
      scope.cutoffAt,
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

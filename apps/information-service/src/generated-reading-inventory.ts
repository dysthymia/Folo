import type { DatabaseSync } from "node:sqlite"

export type GeneratedSourceCounts = {
  sourceKey: string
  inputs: number
  uncovered: number
  hidden: number
  pending: number
  failed: number
  needsContext: number
  invalid: number
}

export type GeneratedMemberFact = {
  sourceKey: string
  visible: boolean
  foldable: boolean
}

const members = "processing_generated_inventory_members"
const totals = "processing_generated_inventory_sources"
const projection = "processing_generated_inventory_projection"
const countFields = ["uncovered", "hidden", "pending", "failed", "needs_context", "invalid"]
const factFields = ["source_key", ...countFields, "visible", "foldable"]
const inputFields = [
  "seq",
  "source_key",
  "item_id",
  "status",
  "release_version",
  "generation",
  "current",
  "decision_id",
]
const decisionFields = ["id", "generation", "release_version"]
const statusFields = ["decision_id", "input_seq", "generation", "release_version", "body"]
const overrideFields = ["source_key", "item_id", "mode"]
const statusPaths = [
  "status",
  "resultIndex.version",
  "resultIndex.supportedSchema",
  "resultIndex.policy",
]
const distinct = (fields: string[]) =>
  fields.map((field) => `OLD.${field} IS NOT NEW.${field}`).join(" OR ")
const putExisting = factFields.map((field) => `${field}=excluded.${field}`).join(",")
const changedFact = factFields
  .map((field) => `excluded.${field} IS NOT ${members}.${field}`)
  .join(" OR ")
const sums = (prefix: string) => countFields.map((field) => `${prefix}.${field}`).join(",")
const delta = (deltaFor: (field: string) => string) =>
  countFields.map((field) => `${field}=${deltaFor(field)}`).join(",")

// 触发器只重算受影响的成员。使用原地 UPSERT 而不是 REPLACE，避免双算或依赖连接的 recursive_triggers 设置。
const refreshFacts = (where: string) => `
  INSERT INTO ${members}(seq,${factFields})
  SELECT seq,${factFields} FROM ${projection} WHERE ${where}
  ON CONFLICT(seq) DO UPDATE SET ${putExisting} WHERE ${changedFact};
`

const decisionInputs = (id: string) =>
  `SELECT seq FROM processing_inputs WHERE current=1 AND status='succeeded' AND decision_id=${id}`
const overrideInputs = (ref: "OLD" | "NEW") =>
  `SELECT seq FROM processing_inputs WHERE current=1 AND source_key=${ref}.source_key AND item_id=${ref}.item_id`
const refreshSeqs = (...queries: string[]) => refreshFacts(`seq IN (${queries.join(" UNION ")})`)

const addSource = `
  UPDATE ${totals} SET inputs=inputs+1,${delta((field) => `${field}+NEW.${field}`)}
  WHERE source_key=NEW.source_key;
  INSERT INTO ${totals}(source_key,inputs,${countFields})
  SELECT NEW.source_key,1,${sums("NEW")}
  WHERE NOT EXISTS(SELECT 1 FROM ${totals} WHERE source_key=NEW.source_key);
`

const removeSource = `
  UPDATE ${totals} SET inputs=inputs-1,${delta((field) => `${field}-OLD.${field}`)}
  WHERE source_key=OLD.source_key;
  DELETE FROM ${totals} WHERE source_key=OLD.source_key AND inputs=0;
`

function installed(db: DatabaseSync): boolean {
  // 表、回填与触发器原子提交；正常打开只查架构标记，不读取业务表。
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(totals)
}

export function installGeneratedReadingInventory(db: DatabaseSync): void {
  if (installed(db)) return
  const nested = db.isTransaction
  db.exec(nested ? "SAVEPOINT install_generated_inventory" : "BEGIN IMMEDIATE")
  try {
    if (!installed(db)) createInventory(db)
    db.exec(nested ? "RELEASE install_generated_inventory" : "COMMIT")
  } catch (error) {
    db.exec(
      nested
        ? "ROLLBACK TO install_generated_inventory; RELEASE install_generated_inventory"
        : "ROLLBACK",
    )
    throw error
  }
}

function createInventory(db: DatabaseSync): void {
  const flags = countFields.map((field) => `${field} INTEGER NOT NULL`).join(",")
  db.exec(`
    CREATE TABLE ${members} (
      seq INTEGER PRIMARY KEY, source_key TEXT NOT NULL, ${flags},
      visible INTEGER NOT NULL, foldable INTEGER NOT NULL
    );
    CREATE TABLE ${totals} (source_key TEXT PRIMARY KEY, inputs INTEGER NOT NULL, ${flags});
    CREATE INDEX IF NOT EXISTS processing_generated_decision_refs
      ON processing_inputs(decision_id) WHERE current=1 AND status='succeeded';
    CREATE INDEX IF NOT EXISTS processing_input_identity
      ON processing_inputs(source_key,item_id,current);

    -- 发布资格按指针与代际判断；状态摘要还必须属于该条输入。旧摘要标为无效，由阅读范围决定是否报错。
    CREATE VIEW ${projection} AS
    WITH joined AS (
      SELECT inputs.seq, inputs.source_key, inputs.status, inputs.release_version,
        decisions.id AS valid_decision_id, overrides.mode AS override_mode,
        json_extract(state.body,'$.status') AS decision_status,
        json_extract(state.body,'$.resultIndex.version') AS projection_version,
        json_extract(state.body,'$.resultIndex.supportedSchema') AS supported_schema,
        json_extract(state.body,'$.resultIndex.policy') AS policy
      FROM processing_inputs AS inputs
      LEFT JOIN entry_decisions AS decisions ON inputs.status='succeeded'
        AND decisions.id=inputs.decision_id AND decisions.generation=inputs.generation
        AND decisions.release_version=inputs.release_version
      LEFT JOIN entry_decision_status AS state ON state.decision_id=decisions.id
        AND state.input_seq=inputs.seq AND state.generation=inputs.generation
        AND state.release_version=inputs.release_version
      LEFT JOIN processing_source_item_overrides AS overrides
        ON overrides.source_key=inputs.source_key AND overrides.item_id=inputs.item_id
      WHERE inputs.current=1
    ), classified AS (
      SELECT *,
        -- 从同一个小策略片段提取 standalone，允许已有表达式索引跳过状态大正文。
        CASE WHEN json_valid(policy) THEN json_extract(policy,'$.standalone') END AS standalone,
        supported_schema IS NOT NULL AND supported_schema NOT IN (0,'') AS supported,
        valid_decision_id IS NOT NULL AND (
          projection_version IS NULL OR projection_version NOT IN (1,'1') OR
          (supported_schema IS NOT NULL AND supported_schema NOT IN (0,'') AND
            (policy IS NULL OR policy IN (0,'')))
        ) AS invalid
      FROM joined
    ), eligibility AS (
      SELECT *, valid_decision_id IS NOT NULL AND NOT invalid AND supported AS eligible
      FROM classified
    ), visibility AS (
      SELECT *,
        override_mode IS 'hide' OR (
          override_mode IS NOT 'restore' AND eligible AND standalone IS NOT 'always' AND
          (standalone IS 'never' OR decision_status IS 'hide')
        ) AS hidden
      FROM eligibility
    )
    SELECT seq, source_key, release_version IS NULL AS uncovered, hidden,
      status IN ('pending','running') AS pending, status='failed' AS failed,
      eligible AND decision_status IS 'needs_context' AS needs_context, invalid,
      eligible AND decision_status IS NOT 'needs_context' AND NOT hidden AS visible,
      eligible AND decision_status IS NOT 'needs_context' AND NOT hidden AND
        override_mode IS NOT 'restore' AND standalone IS NOT 'always' AS foldable
    FROM visibility;

    -- 旧库只进行一次批量回填，后续写入才维护逐条增量。
    INSERT INTO ${members}(seq,${factFields}) SELECT seq,${factFields} FROM ${projection};
    INSERT INTO ${totals}(source_key,inputs,${countFields})
      SELECT source_key,COUNT(*),${countFields.map((field) => `SUM(${field})`)}
      FROM ${members} GROUP BY source_key;

    CREATE TRIGGER processing_generated_member_insert AFTER INSERT ON ${members}
    BEGIN ${addSource} END;
    CREATE TRIGGER processing_generated_member_delete AFTER DELETE ON ${members}
    BEGIN ${removeSource} END;
    CREATE TRIGGER processing_generated_member_move AFTER UPDATE OF source_key ON ${members}
    WHEN OLD.source_key IS NOT NEW.source_key
    BEGIN ${removeSource} ${addSource} END;
    CREATE TRIGGER processing_generated_member_counts AFTER UPDATE ON ${members}
    WHEN OLD.source_key IS NEW.source_key AND (${distinct(countFields)})
    BEGIN
      UPDATE ${totals} SET ${delta((field) => `${field}+NEW.${field}-OLD.${field}`)}
      WHERE source_key=NEW.source_key;
    END;

    -- INSERT OR REPLACE 不一定触发 DELETE；使用新主键重算，覆盖旧成员或撤销已不再 current 的成员。
    CREATE TRIGGER processing_generated_input_insert AFTER INSERT ON processing_inputs
    BEGIN
      DELETE FROM ${members} WHERE seq=NEW.seq AND NEW.current IS NOT 1;
      ${refreshFacts("seq=NEW.seq")}
    END;
    CREATE TRIGGER processing_generated_input_update AFTER UPDATE OF ${inputFields} ON processing_inputs
    WHEN (OLD.current=1 OR NEW.current=1 OR OLD.seq IS NOT NEW.seq) AND (${distinct(inputFields)})
    BEGIN
      DELETE FROM ${members} WHERE seq IN (OLD.seq,NEW.seq)
        AND (seq IS NOT NEW.seq OR NEW.current IS NOT 1);
      ${refreshFacts("seq=NEW.seq")}
    END;
    CREATE TRIGGER processing_generated_input_delete AFTER DELETE ON processing_inputs
    WHEN OLD.current=1
    BEGIN DELETE FROM ${members} WHERE seq=OLD.seq; END;

    CREATE TRIGGER processing_generated_decision_insert AFTER INSERT ON entry_decisions
    BEGIN ${refreshSeqs(decisionInputs("NEW.id"))} END;
    CREATE TRIGGER processing_generated_decision_update AFTER UPDATE OF ${decisionFields} ON entry_decisions
    WHEN ${distinct(decisionFields)}
    BEGIN ${refreshSeqs(decisionInputs("OLD.id"), decisionInputs("NEW.id"))} END;
    CREATE TRIGGER processing_generated_decision_delete AFTER DELETE ON entry_decisions
    BEGIN ${refreshSeqs(decisionInputs("OLD.id"))} END;

    -- 状态行可能用同一决定 ID 替换到别的输入；按决定指针同时刷新旧、新输入，而不只取 NEW.input_seq。
    CREATE TRIGGER processing_generated_status_insert AFTER INSERT ON entry_decision_status
    BEGIN ${refreshSeqs(decisionInputs("NEW.decision_id"))} END;
    CREATE TRIGGER processing_generated_status_update AFTER UPDATE OF ${statusFields} ON entry_decision_status
    WHEN ${distinct(statusFields.slice(0, -1))} OR
      (${statusPaths
        .map(
          (path) => `json_extract(OLD.body,'$.${path}') IS NOT json_extract(NEW.body,'$.${path}')`,
        )
        .join(" OR ")})
    BEGIN ${refreshSeqs(decisionInputs("OLD.decision_id"), decisionInputs("NEW.decision_id"))} END;
    CREATE TRIGGER processing_generated_status_delete AFTER DELETE ON entry_decision_status
    BEGIN ${refreshSeqs(decisionInputs("OLD.decision_id"))} END;

    CREATE TRIGGER processing_generated_override_insert AFTER INSERT ON processing_source_item_overrides
    BEGIN ${refreshSeqs(overrideInputs("NEW"))} END;
    CREATE TRIGGER processing_generated_override_update AFTER UPDATE OF ${overrideFields} ON processing_source_item_overrides
    WHEN ${distinct(overrideFields)}
    BEGIN ${refreshSeqs(overrideInputs("OLD"), overrideInputs("NEW"))} END;
    CREATE TRIGGER processing_generated_override_delete AFTER DELETE ON processing_source_item_overrides
    BEGIN ${refreshSeqs(overrideInputs("OLD"))} END;
  `)
}

export function generatedSourceCounts(
  db: DatabaseSync,
  sourceKeys?: readonly string[],
): GeneratedSourceCounts[] {
  if (sourceKeys?.length === 0) return []
  // 视图、分类和单个订阅只取命中来源的计数，不读其他范围的统计。
  return db
    .prepare(
      `SELECT source_key,inputs,${countFields} FROM ${totals}
      ${sourceKeys ? "WHERE source_key IN (SELECT value FROM json_each(?))" : ""} ORDER BY source_key`,
    )
    .all(...(sourceKeys ? [JSON.stringify(sourceKeys)] : []))
    .map((row) => ({
      sourceKey: String(row.source_key),
      inputs: Number(row.inputs),
      uncovered: Number(row.uncovered),
      hidden: Number(row.hidden),
      pending: Number(row.pending),
      failed: Number(row.failed),
      needsContext: Number(row.needs_context),
      invalid: Number(row.invalid),
    }))
}

export function generatedPossibleHiddenSeqs(db: DatabaseSync): number[] {
  // Old releases may lack a compact decision summary. Validate those inputs against the saved decision.
  return db
    .prepare(
      `
    SELECT m.seq FROM ${members} m CROSS JOIN processing_inputs i ON i.seq=m.seq
    WHERE (m.hidden=1 OR m.invalid=1) AND i.current=1 AND i.status='succeeded'
  `,
    )
    .all()
    .map((row) => Number(row.seq))
}

export function generatedMemberFacts(
  db: DatabaseSync,
  seqs: readonly number[],
): Map<number, GeneratedMemberFact> {
  if (!seqs.length) return new Map()
  // 只按请求的成员序号查整数主键，不读取原文、状态摘要或完整成员库存。
  return new Map(
    db
      .prepare(
        `
        SELECT seq,source_key,visible,foldable FROM ${members}
        WHERE seq IN (SELECT value FROM json_each(?))
      `,
      )
      .all(JSON.stringify(seqs))
      .map((row) => [
        Number(row.seq),
        {
          sourceKey: String(row.source_key),
          visible: row.visible === 1,
          foldable: row.foldable === 1,
        },
      ]),
  )
}

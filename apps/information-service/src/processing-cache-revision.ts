import type { DatabaseSync, StatementSync } from "node:sqlite"

// 只监听影响阅读投影的业务表，快照、报告、票据和缓存本身不触发失效。
const businessTables = [
  "entries",
  "sources",
  "automation_draft",
  "rule_set_releases",
  "processing_inputs",
  "entry_decisions",
  "entry_decision_status",
  "entry_semantic_profiles",
  "entry_tag_index",
  "entry_entity_index",
  "semantic_field_overrides",
  "semantic_override_revisions",
  "processing_entry_overrides",
  "processing_source_item_overrides",
  "processing_material_state",
  "processing_decision_quarantine",
  "processing_dedupe_decisions",
  "processing_dedupe_relations",
  "processing_dedupe_scans",
  "processing_events",
  "processing_event_members",
  "processing_event_publications",
  "processing_event_snapshots",
  "processing_event_corrections",
  "stories",
  "story_revisions",
  "story_current_member_index",
  "story_event_links",
  "story_corrections",
  "story_member_exclusions",
  "story_aggregation_exclusions",
  "story_material_withdrawals",
  "story_read_receipts",
  "story_repair_outcomes",
  "story_announcement_flags",
  "source_sync_states",
  "x_saved_queries",
  "x_post_bindings",
  "official_collection_sync",
  "story_reader_flags",
  "official_collection_entries",
  "subscription_tags",
  "subscription_tag_metadata",
  "source_tag_bindings",
  "managed_source_tag_bindings",
  "source_sync_sources",
  "source_sync_list_memberships",
] as const

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
let transactionReadSequence = 0
const revisionQueries = new WeakMap<
  DatabaseSync,
  { schemaVersion: number; installed: boolean; query: StatementSync }
>()

// 只有触发器定义本身改变且业务表没有迁移时，才需要手动提升这个版本。
const readTriggerVersion = 1

function readTriggersCurrent(db: DatabaseSync) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='processing_read_trigger_install'",
      )
      .get()
  )
    return false
  const marker = db
    .prepare(
      "SELECT 1 FROM processing_read_trigger_install WHERE id=1 AND format_version=? AND schema_version=(SELECT schema_version FROM pragma_schema_version)",
    )
    .get(readTriggerVersion)
  return !!marker && !!db.prepare("SELECT 1 FROM processing_read_revision WHERE id=1").get()
}

// 安装在各业务表建成之后。日常打开只读标记，网页与执行器同时升级时先取得写锁再检查架构。
export function installReadRevision(db: DatabaseSync): void {
  if (readTriggersCurrent(db)) return
  const nested = db.isTransaction
  db.exec(nested ? "SAVEPOINT install_read_revision" : "BEGIN IMMEDIATE")
  try {
    if (!readTriggersCurrent(db)) {
      installReadTriggers(db)
      db.exec(
        "CREATE TABLE IF NOT EXISTS processing_read_trigger_install (id INTEGER PRIMARY KEY CHECK(id=1), format_version INTEGER NOT NULL, schema_version INTEGER NOT NULL)",
      )
      db.prepare(
        "INSERT OR REPLACE INTO processing_read_trigger_install SELECT 1,?,schema_version FROM pragma_schema_version",
      ).run(readTriggerVersion)
    }
    db.exec(nested ? "RELEASE install_read_revision" : "COMMIT")
  } catch (error) {
    db.exec(
      nested ? "ROLLBACK TO install_read_revision; RELEASE install_read_revision" : "ROLLBACK",
    )
    throw error
  }
}

function installReadTriggers(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS processing_read_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL); INSERT OR IGNORE INTO processing_read_revision VALUES(1,0)",
  )
  // 新发布有自己的版本层；移除试用版本的交叉触发器，避免每次标签变化重扫旧材料。
  for (const table of ["content_story_publication_generation", "content_story_reader_state"])
    for (const operation of ["insert", "update", "delete"])
      db.exec(`DROP TRIGGER IF EXISTS processing_read_revision_${table}_${operation}`)
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => String(row.name)),
  )
  // 打开第二个连接时沿用定义相同的触发器，避免改动 schema_version 使所有阅读缓存失效。
  const installed = new Map(
    db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'processing_read_revision_*'",
      )
      .all()
      .map((row) => [String(row.name), String(row.sql)] as const),
  )
  const ensureTrigger = (name: string, event: string, table: string, when: string) => {
    const ddl = `CREATE TRIGGER ${quote(name)} AFTER ${event} ON ${table}${when} BEGIN UPDATE processing_read_revision SET revision=revision+1 WHERE id=1; END`
    if (installed.get(name) === ddl) return
    if (installed.has(name)) db.exec(`DROP TRIGGER ${quote(name)}`)
    db.exec(ddl)
  }
  for (const table of businessTables) {
    if (!tables.has(table)) continue
    const columns = db
      .prepare(`PRAGMA table_info(${quote(table)})`)
      .all()
      .map((row) => String(row.name))
    for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
      const trigger = `processing_read_revision_${table}_${event.toLowerCase()}`
      // 更新所有列均相同时不增加修订号；新增列后重新安装会更新条件。
      const when =
        event === "UPDATE"
          ? ` WHEN ${columns.map((column) => `OLD.${quote(column)} IS NOT NEW.${quote(column)}`).join(" OR ")}`
          : ""
      ensureTrigger(trigger, event, quote(table), when)
    }
  }
  // 元数据中只有来源清单是否已同步影响读取；owner 已由缓存键单独隔离。
  if (tables.has("metadata"))
    for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
      const trigger = `processing_read_revision_metadata_${event.toLowerCase()}`
      const relevant =
        event === "INSERT"
          ? "NEW.key='source_inventory_known'"
          : event === "DELETE"
            ? "OLD.key='source_inventory_known'"
            : "(OLD.key='source_inventory_known' OR NEW.key='source_inventory_known') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)"
      ensureTrigger(trigger, event, "metadata", ` WHEN ${relevant}`)
    }
}

export function readRevision(db: DatabaseSync, ownerId: string | null): string {
  // 架构版本变化才检查版本表，正常轮询只点读当前修订。同一连接也能发现其他进程刚安装的触发器。
  const schemaVersion = Number(db.prepare("PRAGMA schema_version").get()!.schema_version)
  let source = revisionQueries.get(db)
  if (source?.schemaVersion !== schemaVersion) {
    const installed = !!db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='processing_read_revision'")
      .get()
    const query = db.prepare(
      installed
        ? "SELECT revision FROM processing_read_revision WHERE id=1"
        : "SELECT total_changes() AS n,data_version FROM pragma_data_version",
    )
    source = { schemaVersion, installed, query }
    if (!db.isTransaction) revisionQueries.set(db, source)
  }
  const row = source.query.get()
  if (!row) throw new Error("missing_read_revision")
  const revision = source.installed ? row.revision : [row.n, row.data_version]
  // 事务内每次读取都不同，回滚后再次达到同一数字也不能复用未提交缓存。
  const transaction = db.isTransaction ? ++transactionReadSequence : null
  return JSON.stringify([ownerId, db.isTransaction, revision, transaction, schemaVersion])
}

import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"

import { AutomationError } from "./automation-store"
import type { ContentAutomationPolicy, ReadingGroupRules } from "./content-automation-policy"
import { contentDedupeCoverage } from "./content-dedupe-evidence"
import type { ContentTag, ContentTagEntry } from "./content-tags"
import { contentTagEligible, contentTagTerms, dedupeMetadataFields } from "./content-tags"
import type { SourceEntry } from "./folo"
import type { ProcessingDuplicateGroup } from "./processing-duplicates"
import type { SemanticDuplicateEvaluation } from "./semantic-dedupe"

const VERSION = 1
const WINDOW = 48 * 60 * 60 * 1000
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
// 只忽略空白及新闻标题的分隔标点，保留小数点、百分号、负号、型号和金额。
export const contentDedupeTitleKeySql = (column = "payload") =>
  [" ", ":", ",", ";", "、"].reduce(
    (expression, separator) => `replace(${expression},'${separator}','')`,
    `json_extract(${column},'$.title')`,
  )
const titleKey = (title: string) => title.replaceAll(/[ :,;、]/gu, "")
type Row = Record<string, SQLOutputValue>
export type ContentDedupeItem = {
  seq: number
  owner: string
  version: string
  entry: ContentTagEntry
  material: SourceEntry | null
  materialStatus: string
}
export type ContentDedupePair = {
  key: string
  attempt: string
  items: [ContentDedupeItem, ContentDedupeItem]
}
export type ContentDedupeRole = {
  engine: "content-tags"
  itemId: string
  inputSeq: number
  kind: "keeper" | "merged" | "restored"
  reason: string | null
  relatedEntryIds: string[]
  storyId: null
  storyTitle: null
  relatedEntryPreviews?: Array<{
    itemId: string
    title: string | null
    sourceTitle: string | null
    publishedAt: string | null
    url: string | null
  }>
}

/** 标签或同标题召回共用增量队列、完整材料与比较缓存，不读取旧决定。 */
export class ContentDedupeStore {
  private cachedRoles?: { key: string; version: string; roles: ContentDedupeRole[] }

  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly sourceTitle: (key: string) => string = (key) => key,
    private readonly policy?: ContentAutomationPolicy,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_dedupe_queue (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(owner_id,source_key,item_id)
      );
      -- 由同账号队列索引隐含的rowid顺序取最新入队项，避免全队列排序。
      CREATE INDEX IF NOT EXISTS content_dedupe_queue_order ON content_dedupe_queue(owner_id);
      CREATE TABLE IF NOT EXISTS content_dedupe_items (
        seq INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL,
        version TEXT NOT NULL, tag_fingerprint TEXT NOT NULL, labels TEXT NOT NULL, payload TEXT NOT NULL,
        material TEXT, material_status TEXT NOT NULL DEFAULT 'missing', restored INTEGER NOT NULL DEFAULT 0,
        UNIQUE(owner_id,source_key,item_id)
      );
      CREATE TABLE IF NOT EXISTS content_dedupe_pairs (
        pair_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, left_seq INTEGER NOT NULL, right_seq INTEGER NOT NULL,
        left_version TEXT NOT NULL, right_version TEXT NOT NULL, status TEXT NOT NULL,
        attempt TEXT, updated_at INTEGER NOT NULL, duplicate INTEGER NOT NULL DEFAULT 0,
        keep_seq INTEGER, hide_seq INTEGER, confidence REAL NOT NULL DEFAULT 0, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS content_dedupe_pending ON content_dedupe_pairs(owner_id,status,updated_at);
      CREATE INDEX IF NOT EXISTS content_dedupe_hidden ON content_dedupe_pairs(owner_id,duplicate,hide_seq);
      CREATE INDEX IF NOT EXISTS content_dedupe_left ON content_dedupe_pairs(owner_id,left_seq) WHERE duplicate=1;
      CREATE INDEX IF NOT EXISTS content_dedupe_right ON content_dedupe_pairs(owner_id,right_seq) WHERE duplicate=1;
      CREATE INDEX IF NOT EXISTS content_dedupe_restored ON content_dedupe_items(owner_id,restored);
      CREATE TABLE IF NOT EXISTS content_dedupe_runs (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL,
        pair_count INTEGER NOT NULL, model TEXT, duration_ms INTEGER, usage TEXT
      );
      CREATE TABLE IF NOT EXISTS content_dedupe_meta (key TEXT PRIMARY KEY);
    `)
    this.installRoleRevision()
    // 只在首次安装接入已打好的标签；以后由变更事件推进，不在每轮扫描文章库。
    if (!db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='seed-v1'").get()) {
      db.exec(`INSERT OR IGNORE INTO content_dedupe_queue
        SELECT owner_id,source_key,item_id,1 FROM content_tag_items WHERE status='ready';
        INSERT OR IGNORE INTO content_dedupe_meta VALUES('seed-v1');`)
    }
    // 只迁移一次事件触发器；已有长标题由表达式索引直接覆盖，不复制正文或重打标签。
    if (
      !db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='title-queue-v1'").get() ||
      !db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='title-key-v2'").get()
    ) {
      db.exec("SAVEPOINT content_dedupe_title_migration")
      try {
        db.exec(`
          DROP INDEX IF EXISTS content_dedupe_title_reference;
          CREATE INDEX content_dedupe_title_reference ON content_tag_items
            (owner_id,${contentDedupeTitleKeySql()},read_state,published_at DESC,source_key,item_id)
            WHERE length(json_extract(payload,'$.title'))>=8;
          DROP TRIGGER IF EXISTS content_dedupe_tag_insert;
          DROP TRIGGER IF EXISTS content_dedupe_tag_update;
          CREATE TRIGGER content_dedupe_tag_insert AFTER INSERT ON content_tag_items
          WHEN NEW.status='ready' OR length(json_extract(NEW.payload,'$.title'))>=8 BEGIN
            INSERT INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1)
            ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1;
          END;
          CREATE TRIGGER content_dedupe_tag_update AFTER UPDATE ON content_tag_items
          WHEN (NEW.status='ready' AND OLD.status<>NEW.status) OR OLD.fingerprint<>NEW.fingerprint
            OR OLD.labels<>NEW.labels OR OLD.read_state IS NOT NEW.read_state
            OR OLD.published_at<>NEW.published_at
            OR json_extract(OLD.payload,'$.materialVersion') IS NOT json_extract(NEW.payload,'$.materialVersion')
          BEGIN
            INSERT INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1)
            ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1;
          END;
        `)
        // 既有库存只接入真正同标题的未读条目；新文章以后只走增量事件。
        db.prepare(
          `INSERT OR IGNORE INTO content_dedupe_queue
          SELECT i.owner_id,i.source_key,i.item_id,1 FROM content_tag_items i
          WHERE length(json_extract(i.payload,'$.title'))>=8 AND i.read_state=0 AND i.published_at<=?
          AND EXISTS (SELECT 1 FROM content_tag_items other
            WHERE other.owner_id=i.owner_id AND length(json_extract(other.payload,'$.title'))>=8
              AND ${contentDedupeTitleKeySql("other.payload")}=${contentDedupeTitleKeySql("i.payload")}
              AND other.item_id<>i.item_id AND other.published_at<=?
              AND (other.read_state=0 OR (other.read_state=1 AND other.published_at>=?)))
        `,
        ).run(
          new Date().toISOString(),
          new Date().toISOString(),
          new Date(Date.now() - WINDOW).toISOString(),
        )
        db.exec(
          "INSERT OR IGNORE INTO content_dedupe_meta VALUES('title-queue-v1'); INSERT OR IGNORE INTO content_dedupe_meta VALUES('title-key-v2'); RELEASE content_dedupe_title_migration",
        )
      } catch (error) {
        db.exec(
          "ROLLBACK TO content_dedupe_title_migration; RELEASE content_dedupe_title_migration",
        )
        throw error
      }
    }
    this.installEligibilityQueue()
  }

  private installEligibilityQueue() {
    const changed = (old: string, next: string, fields: readonly string[]) =>
      fields.map((field) => `json_extract(${old},'$.${field}') IS NOT json_extract(${next},'$.${field}')`).join(" OR ")
    const upsert = `ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1`
    if (!this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='eligibility-tag-v1'").get()) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS content_dedupe_tag_update;
        CREATE TRIGGER content_dedupe_tag_update AFTER UPDATE ON content_tag_items
        WHEN (NEW.status='ready' AND OLD.status<>NEW.status) OR OLD.fingerprint<>NEW.fingerprint
          OR OLD.labels<>NEW.labels OR OLD.read_state IS NOT NEW.read_state OR OLD.published_at<>NEW.published_at
          OR ${changed("OLD.payload","NEW.payload",["materialVersion","content",...dedupeMetadataFields])}
        BEGIN INSERT INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1)
          ${upsert}; END;
        INSERT INTO content_dedupe_meta VALUES('eligibility-tag-v1');
      `)
    }
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get()) return
    if (this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='eligibility-entries-v1'").get()) return
    const fields = [...dedupeMetadataFields,"content","originalContent"]
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS content_dedupe_tag_entry_key ON content_tag_items(source_key,item_id);
      CREATE TRIGGER content_dedupe_entry_insert BEFORE INSERT ON entries
      WHEN EXISTS (SELECT 1 FROM content_tag_items t WHERE t.source_key=NEW.source_key AND t.item_id=NEW.id)
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.source_key=NEW.source_key AND e.id=NEW.id
        AND NOT (${changed("e.body","NEW.body",fields)}))
      BEGIN INSERT INTO content_dedupe_queue
        SELECT owner_id,source_key,item_id,1 FROM content_tag_items
        WHERE source_key=NEW.source_key AND item_id=NEW.id
        ${upsert}; END;
      CREATE TRIGGER content_dedupe_entry_update AFTER UPDATE ON entries
      WHEN EXISTS (SELECT 1 FROM content_tag_items t WHERE t.source_key=NEW.source_key AND t.item_id=NEW.id)
        AND (${changed("OLD.body","NEW.body",fields)})
      BEGIN INSERT INTO content_dedupe_queue
        SELECT owner_id,source_key,item_id,1 FROM content_tag_items
        WHERE source_key=NEW.source_key AND item_id=NEW.id
        ${upsert}; END;
      INSERT INTO content_dedupe_meta VALUES('eligibility-entries-v1');
    `)
  }

  // 规则版本变化只重新召回候选，不删除已经付费的正文及比较结果。
  private refreshPolicy(owner: string) {
    if (!this.policy) return
    const version =
      this.policy.dedupeQueueVersion?.() ?? this.policy.queueVersion?.() ?? this.policy.version()
    const prefix = `policy:${owner}:`
    const key = prefix + version
    if (this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key=?").get(key)) return
    const oldKey = this.db
      .prepare("SELECT key FROM content_dedupe_meta WHERE key LIKE ?")
      .get(`${prefix}%`)?.key
    // 只有能证明旧标记就是当前规则时才原地换版本，保留所有在途代次。
    const previous = this.policy.previousDedupeQueueVersion?.()
    if (previous && oldKey === prefix + previous) {
      this.db.prepare("UPDATE content_dedupe_meta SET key=? WHERE key=?").run(key, oldKey)
      return
    }
    // 旧版本按全局读修订记录复查。分类/视图条件不受文章级写入影响；
    // 若规则配置摘要完全一致，可原地迁移标记而不再次重排库存。
    // 任何文章/List 条件、配置变化或不能识别的旧版本仍走原有召回。
    if (/^[a-f0-9]{64}$/.test(version) && this.policy.dedupeRoleVersion?.() === version) {
      let legacyVersion = typeof oldKey === "string" ? oldKey.slice(prefix.length) : ""
      if (legacyVersion.startsWith("[")) {
        try {
          const parsed: unknown = JSON.parse(legacyVersion)
          legacyVersion = Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : ""
        } catch {
          legacyVersion = ""
        }
      }
      if (
        legacyVersion.split(":")[0] === version ||
        legacyVersion.split(":")[0] === this.policy.dedupeLegacyQueueVersion?.()
      ) {
        this.db.prepare("UPDATE content_dedupe_meta SET key=? WHERE key=?").run(key, oldKey!)
        return
      }
    }
    this.db.prepare("DELETE FROM content_dedupe_meta WHERE key LIKE ?").run(`${prefix}%`)
    this.db
      .prepare(
        `INSERT INTO content_dedupe_queue
      SELECT owner_id,source_key,item_id,1 FROM content_tag_items WHERE owner_id=? AND (status='ready' OR (read_state=0 AND length(json_extract(payload,'$.title'))>=8))
      ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1`,
      )
      .run(owner)
    this.db.prepare("INSERT INTO content_dedupe_meta VALUES(?)").run(key)
  }

  // 领取后到模型调用前仍可能修改规则；工作器和完成入口共用当前身份检查。
  permitted(pair: ContentDedupePair): boolean {
    if (this.ownerId() !== pair.items[0].owner) return false
    const items = pair.items.map((item) => this.current(item))
    return Boolean(
      items[0] &&
      items[1] &&
      (!this.policy || this.policy.allowsPair("dedupe", items[0].entry, items[1].entry)),
    )
  }

  private item(row: Row): ContentDedupeItem {
    return {
      seq: Number(row.seq),
      owner: String(row.owner_id),
      version: String(row.version),
      entry: JSON.parse(String(row.payload)) as ContentTagEntry,
      material: row.material ? (JSON.parse(String(row.material)) as SourceEntry) : null,
      materialStatus: String(row.material_status),
    }
  }

  private sync(row: Row) {
    const materialVersion =
      (JSON.parse(String(row.payload)) as ContentTagEntry).materialVersion ?? null
    const previous = this.db
      .prepare(
        `SELECT version,tag_fingerprint,
      json_extract(payload,'$.materialVersion') AS material_version FROM content_dedupe_items
      WHERE owner_id=? AND source_key=? AND item_id=?`,
      )
      .get(row.owner_id!, row.source_key!, row.item_id!)
    // 标签补全或同义标签调整不改变正文证据，沿用旧版本以免再次抓取、再次付费。
    const version =
      previous &&
      previous.tag_fingerprint === row.fingerprint &&
      previous.material_version === materialVersion
        ? String(previous.version)
        : digest([VERSION, row.fingerprint, row.labels, materialVersion])
    this.db
      .prepare(
        `INSERT INTO content_dedupe_items
      (owner_id,source_key,item_id,version,tag_fingerprint,labels,payload) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET
        material=CASE WHEN version=excluded.version THEN material ELSE NULL END,
        material_status=CASE WHEN version=excluded.version THEN material_status ELSE 'missing' END,
        version=excluded.version,tag_fingerprint=excluded.tag_fingerprint,labels=excluded.labels,payload=excluded.payload`,
      )
      .run(
        row.owner_id!,
        row.source_key!,
        row.item_id!,
        version,
        row.fingerprint!,
        row.labels!,
        row.payload!,
      )
    return this.item(
      this.db
        .prepare(
          "SELECT * FROM content_dedupe_items WHERE owner_id=? AND source_key=? AND item_id=?",
        )
        .get(row.owner_id!, row.source_key!, row.item_id!)!,
    )
  }

  /** 同标题无需等标签；候选仍至多12对，正文判断、规则与缓存共用原通道。 */
  plan(now = Date.now()) {
    const owner = this.ownerId()
    if (!owner) return 0
    this.refreshPolicy(owner)
    // 和最早未读阅读顺序一致，已读参考仍能作为候选。
    const queue = this.db
      .prepare(
        `SELECT q.* FROM content_dedupe_queue q LEFT JOIN content_tag_items t
        ON t.owner_id=q.owner_id AND t.source_key=q.source_key AND t.item_id=q.item_id
        WHERE q.owner_id=? ORDER BY (t.read_state IS NOT 0),t.published_at,q.rowid LIMIT 24`,
      )
      .all(owner)
    let planned = 0
    // 入库已做NFKC；索引键仅归一化分隔标点，仍按完整标题键精确查找。
    const titleRows = this.db.prepare(`SELECT * FROM content_tag_items
      WHERE owner_id=? AND length(json_extract(payload,'$.title'))>=8
        AND ${contentDedupeTitleKeySql()}=? AND read_state=?
        AND published_at>=? AND published_at<=? AND item_id<>?
      ORDER BY published_at DESC,source_key,item_id LIMIT 16`)
    this.db.exec("SAVEPOINT content_dedupe_plan")
    try {
      for (const queued of queue) {
        const tag = this.db
          .prepare(
            "SELECT * FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
          )
          .get(owner, queued.source_key!, queued.item_id!)
        const entry = tag ? (JSON.parse(String(tag.payload)) as ContentTagEntry) : null
        if (tag && entry && contentTagEligible(entry, now)) {
          // 已有综述依赖ready材料库存；未完成标签且没有候选时不额外创建材料行。
          let target = tag.status === "ready" ? this.sync(tag) : null
          const labels =
            tag.status === "ready" ? (JSON.parse(String(tag.labels)) as ContentTag[]) : []
          const found = new Map<string, { row: Row; shared: number; exactTitle: boolean }>()
          if (entry.title.length >= 8) {
            for (const readState of [0, ...(entry.read === false ? [1] : [])]) {
              for (const row of titleRows.all(
                owner,
                titleKey(entry.title),
                readState,
                readState === 0 ? "0000-01-01T00:00:00.000Z" : new Date(now - WINDOW).toISOString(),
                new Date(now).toISOString(),
                entry.id,
              )) {
                found.set(JSON.stringify([row.source_key, row.item_id]), {
                  row,
                  shared: 0,
                  exactTitle: true,
                })
              }
            }
          }
          for (const label of labels) {
            // 读态资格在LIMIT前过滤，超过48小时的未读也通过倒排索引参加召回。
            // 未读和已读分别限量，近期已读不能挤掉历史未读的召回名额。
            const rows = [0, ...(entry.read === false ? [1] : [])].flatMap((readState) =>
              this.db
                .prepare(
                  `SELECT i.* FROM content_tag_members m
              JOIN content_tag_items i ON i.owner_id=m.owner_id AND i.source_key=m.source_key AND i.item_id=m.item_id
              WHERE m.owner_id=? AND m.label_id=? AND i.status='ready' AND m.published_at<=?
                AND m.read_state=? AND m.published_at>=?
                AND m.item_id<>?
              ORDER BY m.published_at DESC,m.source_key,m.item_id LIMIT 64`,
                )
                .all(
                  owner,
                  label.id,
                  new Date(now).toISOString(),
                  readState,
                  readState === 0
                    ? "0000-01-01T00:00:00.000Z"
                    : new Date(now - WINDOW).toISOString(),
                  entry.id,
                ),
            )
            for (const row of rows) {
              const key = JSON.stringify([row.source_key, row.item_id])
              found.set(key, {
                row,
                shared: (found.get(key)?.shared ?? 0) + 1,
                exactTitle: found.get(key)?.exactTitle ?? false,
              })
            }
          }
          const terms = new Set(contentTagTerms(entry.title))
          const score = (value: { row: Row; shared: number; exactTitle: boolean }) =>
            Number(value.exactTitle) * 1_000_000 +
            value.shared * 1000 +
            contentTagTerms(
              (JSON.parse(String(value.row.payload)) as ContentTagEntry).title,
            ).filter((term) => terms.has(term)).length
          const candidates = [...found.values()]
            .filter(
              ({ row }) =>
                !this.policy ||
                this.policy.allowsPair(
                  "dedupe",
                  entry,
                  JSON.parse(String(row.payload)) as ContentTagEntry,
                ),
            )
            .sort((a, b) => score(b) - score(a))
            .slice(0, 12)
          for (const candidate of candidates) {
            target ??= this.sync(tag)
            const other = this.sync(candidate.row)
            const [left, right] = [target, other].sort((a, b) =>
              a.entry.id.localeCompare(b.entry.id),
            ) as [ContentDedupeItem, ContentDedupeItem]
            // 同一上游文章跨Feed/List不重复付费，内容版本不同仍须重新核验。
            const key = digest([
              VERSION,
              owner,
              left.entry.id,
              left.version,
              right.entry.id,
              right.version,
            ])
            planned += Number(
              this.db
                .prepare(
                  `INSERT INTO content_dedupe_pairs
              (pair_key,owner_id,left_seq,right_seq,left_version,right_version,status,updated_at)
              VALUES(?,?,?,?,?,?,'pending',?)
              ON CONFLICT(pair_key) DO UPDATE SET status='pending',updated_at=excluded.updated_at
              WHERE content_dedupe_pairs.status='ineligible'`,
                )
                .run(key, owner, left.seq, right.seq, left.version, right.version, now).changes,
            )
          }
        }
        this.db
          .prepare(
            "DELETE FROM content_dedupe_queue WHERE owner_id=? AND source_key=? AND item_id=? AND generation=?",
          )
          .run(owner, queued.source_key!, queued.item_id!, queued.generation!)
      }
      this.db.exec("RELEASE content_dedupe_plan")
    } catch (error) {
      this.db.exec("ROLLBACK TO content_dedupe_plan; RELEASE content_dedupe_plan")
      throw error
    }
    return planned
  }

  private current(item: ContentDedupeItem) {
    const row = this.db
      .prepare(
        `SELECT i.*,t.payload AS current_payload,t.read_state AS current_read,t.published_at AS current_published
          FROM content_dedupe_items i JOIN content_tag_items t
      ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
      WHERE i.owner_id=? AND i.seq=? AND i.version=? 
        AND t.fingerprint=i.tag_fingerprint
        AND json_extract(t.payload,'$.materialVersion') IS json_extract(i.payload,'$.materialVersion')`,
      )
      .get(item.owner, item.seq, item.version)
    if (!row) return null
    const current = this.item(row)
    current.entry = JSON.parse(String(row.current_payload)) as ContentTagEntry
    // 排队后读态可能变化，领取前始终以标签索引的最新读态为准。
    current.entry.read = row.current_read === null ? null : row.current_read === 1
    current.entry.publishedAt = String(row.current_published)
    return current
  }

  claim(now = Date.now()): ContentDedupePair[] {
    const owner = this.ownerId()
    if (!owner) return []
    // 请求结果未知时不自动重发，避免崩溃或超时后重复付费。
    this.db
      .prepare(
        "UPDATE content_dedupe_pairs SET status='failed',attempt=NULL WHERE owner_id=? AND status='running' AND updated_at<?",
      )
      .run(owner, now - 240_000)
    // 按最早未读成员领取，已在执行的付费请求继续完成。
    const pending = this.db
      .prepare(
        `SELECT p.* FROM content_dedupe_pairs p
          LEFT JOIN content_dedupe_items l ON l.seq=p.left_seq AND l.owner_id=p.owner_id
          LEFT JOIN content_dedupe_items r ON r.seq=p.right_seq AND r.owner_id=p.owner_id
          LEFT JOIN content_tag_items lt ON lt.owner_id=l.owner_id AND lt.source_key=l.source_key AND lt.item_id=l.item_id
          LEFT JOIN content_tag_items rt ON rt.owner_id=r.owner_id AND rt.source_key=r.source_key AND rt.item_id=r.item_id
          WHERE p.owner_id=? AND p.status='pending'
          ORDER BY (lt.read_state IS NOT 0 AND rt.read_state IS NOT 0),
            CASE
              WHEN lt.read_state=0 AND rt.read_state=0 THEN min(lt.published_at,rt.published_at)
              WHEN lt.read_state=0 THEN lt.published_at
              WHEN rt.read_state=0 THEN rt.published_at
            END,p.updated_at,p.rowid LIMIT 16`,
      )
      .all(owner)
    const pairs: ContentDedupePair[] = []
    for (const row of pending) {
      const items = [Number(row.left_seq), Number(row.right_seq)].map((seq) =>
        this.db
          .prepare("SELECT * FROM content_dedupe_items WHERE owner_id=? AND seq=?")
          .get(owner, seq),
      )
      const left = items[0] ? this.current(this.item(items[0])) : null
      const right = items[1] ? this.current(this.item(items[1])) : null
      const eligible =
        left &&
        right &&
        left.version === row.left_version &&
        right.version === row.right_version &&
        contentTagEligible(left.entry, now) &&
        contentTagEligible(right.entry, now) &&
        (left.entry.read === false || right.entry.read === false) &&
        (!this.policy || this.policy.allowsPair("dedupe", left.entry, right.entry))
      if (!eligible) {
        this.db
          // 尚未付费而临时失去读态资格的任务，重新标未读后可以恢复比较。
          .prepare("UPDATE content_dedupe_pairs SET status=? WHERE pair_key=?")
          .run(
            left &&
              right &&
              left.version === row.left_version &&
              right.version === row.right_version
              ? "ineligible"
              : "obsolete",
            row.pair_key!,
          )
        continue
      }
      const attempt = randomUUID()
      const changed = this.db
        .prepare(
          "UPDATE content_dedupe_pairs SET status='running',attempt=?,updated_at=? WHERE pair_key=? AND status='pending'",
        )
        .run(attempt, now, row.pair_key!).changes
      if (changed) pairs.push({ key: String(row.pair_key), attempt, items: [left, right] })
      if (pairs.length >= 3) break
    }
    return pairs
  }

  saveMaterial(item: ContentDedupeItem, material: SourceEntry | null) {
    if (this.ownerId() !== item.owner || !this.current(item)) return
    this.db
      .prepare(
        "UPDATE content_dedupe_items SET material=?,material_status=? WHERE owner_id=? AND seq=? AND version=?",
      )
      .run(
        material ? JSON.stringify(material) : null,
        material ? "ready" : "failed",
        item.owner,
        item.seq,
        item.version,
      )
    item.material = material
    item.materialStatus = material ? "ready" : "failed"
  }

  // 仅退回尚未发送的候选；已发送但结果未知的请求始终不自动重试。
  defer(pair: ContentDedupePair) {
    this.db
      .prepare(
        "UPDATE content_dedupe_pairs SET status='pending',attempt=NULL WHERE owner_id=? AND pair_key=? AND status='running' AND attempt=?",
      )
      .run(this.ownerId() ?? "", pair.key, pair.attempt)
  }

  finish(pair: ContentDedupePair, evaluation: SemanticDuplicateEvaluation | null) {
    if (this.ownerId() !== pair.items[0].owner) return
    const [left, right] = pair.items
    // 暂停或缩小规则只撤销当前应用权限，已付费的同版本正文判定仍应缓存供恢复后复用。
    const valid = Boolean(this.current(left) && this.current(right))
    const positive =
      valid &&
      evaluation?.status === "decided" &&
      evaluation.duplicate &&
      evaluation.confidence >= 0.85
    const keep = pair.items.find((item) => item.entry.id === evaluation?.keepEntryId)
    const hide = pair.items.find((item) => item.entry.id === evaluation?.hideEntryId)
    // 写入边界再次核对完整材料，模型方向或读态修正也不能绕过覆盖保护。
    const duplicate = Boolean(
      positive &&
      keep &&
      hide &&
      keep.seq !== hide.seq &&
      contentDedupeCoverage(pair.items, keep.entry.id, hide.entry.id),
    )
    this.db
      .prepare(
        `UPDATE content_dedupe_pairs SET status=?,duplicate=?,keep_seq=?,hide_seq=?,confidence=?,reason=?,attempt=NULL
      WHERE pair_key=? AND status='running' AND attempt=?`,
      )
      .run(
        !valid ? "obsolete" : (evaluation?.status ?? "failed"),
        Number(duplicate),
        duplicate ? keep!.seq : null,
        duplicate ? hide!.seq : null,
        evaluation?.confidence ?? 0,
        evaluation?.reason ?? null,
        pair.key,
        pair.attempt,
      )
  }

  recordRun(
    count: number,
    status: string,
    response?: { model?: string; durationMs?: number; usage?: unknown },
  ) {
    const owner = this.ownerId()
    if (!owner) return
    this.db
      .prepare("INSERT INTO content_dedupe_runs VALUES(?,?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        owner,
        Date.now(),
        status,
        count,
        response?.model ?? null,
        response?.durationMs ?? null,
        JSON.stringify(response?.usage ?? null),
      )
  }

  private installRoleRevision() {
    // 只有已确定的重复关系、人工恢复和它们引用的原文会影响时间线角色。
    const involved = (item: string) =>
      [
        `${item}.restored=1`,
        ...["left_seq", "right_seq"].map(
          (side) =>
            `EXISTS(SELECT 1 FROM content_dedupe_pairs p WHERE p.owner_id=${item}.owner_id
          AND p.${side}=${item}.seq AND p.duplicate=1)`,
        ),
      ].join(" OR ")
    const conditions = {
      content_dedupe_pairs: (ref: string) => `${ref}.duplicate=1`,
      content_dedupe_items: involved,
      content_tag_items: (ref: string) =>
        `EXISTS(SELECT 1 FROM content_dedupe_items i WHERE i.owner_id=${ref}.owner_id
          AND i.source_key=${ref}.source_key AND i.item_id=${ref}.item_id AND (${involved("i")}))`,
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS content_dedupe_role_revision (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO content_dedupe_role_revision VALUES(1,0);`)
    for (const [table, condition] of Object.entries(conditions))
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const refs =
          operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "DELETE" ? "OLD" : "NEW"]
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_roles_${operation.toLowerCase()}
          AFTER ${operation} ON ${table} WHEN ${refs.map(condition).join(" OR ")}
          BEGIN UPDATE content_dedupe_role_revision SET revision=revision+1 WHERE id=1; END;`)
      }
  }

  /** 角色只读取当前有效的独立关系；人工恢复优先，包含链必须最终指向可见代表。 */
  private projection(policy: ReadingGroupRules | undefined) {
    const owner = this.ownerId()
    const items = new Map<number, ContentDedupeItem>()
    const restored = new Set<number>()
    if (!owner)
      return { items, restored, edges: new Map<number, { keep: number; reason: string | null }>() }
    const rows = this.db
      .prepare(
        `SELECT i.seq,i.owner_id,i.source_key,i.item_id,i.version,i.restored,
          json_remove(t.payload,'$.content','$.description') AS payload,NULL AS material,i.material_status
          FROM content_dedupe_items i JOIN content_tag_items t
      ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
      WHERE i.owner_id=? AND t.fingerprint=i.tag_fingerprint
        AND json_extract(t.payload,'$.materialVersion') IS json_extract(i.payload,'$.materialVersion')
        AND i.seq IN (
          SELECT left_seq FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1
          UNION SELECT right_seq FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1
          UNION SELECT seq FROM content_dedupe_items WHERE owner_id=? AND restored=1)`,
      )
      .all(owner, owner, owner, owner)
    for (const row of rows) {
      items.set(Number(row.seq), this.item(row))
      if (row.restored === 1) restored.add(Number(row.seq))
    }
    const edges = new Map<number, { keep: number; reason: string | null }>()
    const pairs = this.db
      .prepare(
        "SELECT * FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1 ORDER BY confidence DESC,updated_at,pair_key",
      )
      .all(owner)
    for (const pair of pairs) {
      const left = items.get(Number(pair.left_seq)),
        right = items.get(Number(pair.right_seq))
      const keep = Number(pair.keep_seq),
        hide = Number(pair.hide_seq)
      if (
        !left ||
        !right ||
        left.version !== pair.left_version ||
        right.version !== pair.right_version ||
        restored.has(hide) ||
        edges.has(hide) ||
        keep === hide ||
        (policy &&
          (!policy.allowsPair("dedupe", left.entry, right.entry) ||
            !items.get(hide) ||
            !policy.canHide("dedupe", items.get(hide)!.entry, [left.entry, right.entry])))
      )
        continue
      // 同一上游条目可能同时出现在Feed/List；恢复一个身份时所有视图都要恢复。
      if ([...restored].some((seq) => items.get(seq)?.entry.id === items.get(hide)?.entry.id))
        continue
      let cursor = keep
      const visited = new Set([hide])
      while (edges.has(cursor) && !visited.has(cursor)) {
        visited.add(cursor)
        cursor = edges.get(cursor)!.keep
      }
      if (visited.has(cursor)) continue
      edges.set(hide, { keep, reason: pair.reason ? String(pair.reason) : null })
    }
    return { items, restored, edges }
  }

  private buildRoles(): ContentDedupeRole[] {
    const policy = this.policy?.readingSnapshot?.() ?? this.policy
    const { items, restored, edges } = this.projection(policy)
    // 列表投影只读取轻量元数据，不能为了角标解析所有成员的完整正文。
    const byId = new Map([...items.values()].map((item) => [item.entry.id, item]))
    const roles = new Map<string, ContentDedupeRole>()
    const base = (item: ContentDedupeItem, kind: ContentDedupeRole["kind"]): ContentDedupeRole => ({
      engine: "content-tags",
      itemId: item.entry.id,
      inputSeq: item.seq,
      kind,
      reason: null,
      relatedEntryIds: [],
      storyId: null,
      storyTitle: null,
    })
    for (const seq of restored) {
      const item = items.get(seq)!
      roles.set(item.entry.id, base(item, "restored"))
    }
    for (const [hide, edge] of edges) {
      const hidden = items.get(hide)!
      let keep = edge.keep
      const reasons = [edge.reason]
      while (edges.has(keep)) {
        const next = edges.get(keep)!
        reasons.push(next.reason)
        keep = next.keep
      }
      const keeper = items.get(keep)!
      // 包含链不能把不同规则的局部授权串成跨范围的最终隐藏关系。
      if (
        policy &&
        (!policy.allowsPair("dedupe", hidden.entry, keeper.entry) ||
          !policy.canHide("dedupe", hidden.entry, [hidden.entry, keeper.entry]))
      )
        continue
      if (keeper.entry.id === hidden.entry.id || roles.get(hidden.entry.id)?.kind === "restored")
        continue
      roles.set(hidden.entry.id, {
        ...base(hidden, "merged"),
        reason: reasons.filter(Boolean).join("\n"),
        relatedEntryIds: [keeper.entry.id],
      })
      const role = roles.get(keeper.entry.id) ?? base(keeper, "keeper")
      // 恢复篇仍能成为保留方；重复组数量与隐藏身份保持一致。
      role.kind = "keeper"
      role.relatedEntryIds = [...new Set([...role.relatedEntryIds, hidden.entry.id])]
      roles.set(keeper.entry.id, role)
    }
    for (const role of roles.values())
      if (role.kind === "keeper") {
        role.relatedEntryPreviews = role.relatedEntryIds.slice(0, 5).flatMap((id) => {
          const item = byId.get(id)
          return item
            ? [
                {
                  itemId: id,
                  title: item.entry.title,
                  sourceTitle: this.sourceTitle(item.entry.sourceKey),
                  publishedAt: item.entry.publishedAt,
                  url: item.entry.url,
                },
              ]
            : []
        })
      }
    return [...roles.values()]
  }

  private roleSnapshot() {
    const key = JSON.stringify([
      this.ownerId(),
      this.policy?.dedupeRoleVersion?.() ?? this.policy?.version(),
      this.db.prepare("SELECT revision FROM content_dedupe_role_revision WHERE id=1").get()
        ?.revision,
    ])
    if (!this.db.isTransaction && this.cachedRoles?.key === key) return this.cachedRoles
    const snapshot = { key, version: randomUUID(), roles: this.buildRoles() }
    // 临时事务可回滚，不能把尚未提交的角色保存为下次轮询的依据。
    if (!this.db.isTransaction) this.cachedRoles = snapshot
    return snapshot
  }

  roles() {
    return this.roleSnapshot().roles
  }

  roleUpdates(knownVersion: string) {
    const { version, roles } = this.roleSnapshot()
    return knownVersion === version ? { version, unchanged: true as const } : { version, roles }
  }

  group(
    seq: number,
    page: { offset: number; limit: number; expectedFingerprint?: string },
  ): ProcessingDuplicateGroup {
    const roles = this.roles()
    const keeper = roles.find((role) => role.inputSeq === seq && role.kind === "keeper")
    if (!keeper) throw new AutomationError("invalid_target")
    const owner = this.ownerId()!
    const member = (role: ContentDedupeRole) => {
      const row = this.db
        .prepare(
          "SELECT seq,owner_id,version,json_remove(payload,'$.content','$.description') AS payload,NULL AS material,material_status FROM content_dedupe_items WHERE owner_id=? AND seq=?",
        )
        .get(owner, role.inputSeq)!
      const item = this.item(row)
      return {
        itemId: role.itemId,
        inputSeq: item.seq,
        contentVersion: item.version,
        title: item.entry.title,
        sourceTitle: this.sourceTitle(item.entry.sourceKey),
        publishedAt: item.entry.publishedAt,
        url: item.entry.url,
        reason: role.reason,
        canRestore: role.kind === "merged",
        overrideRevision: 0,
      }
    }
    const members = keeper.relatedEntryIds.flatMap((id) => {
      const role = roles.find(
        (value) =>
          value.itemId === id &&
          value.kind === "merged" &&
          value.relatedEntryIds.includes(keeper.itemId),
      )
      return role ? [member(role)] : []
    })
    const representative = member(keeper)
    const fingerprint = digest([representative, members])
    if (page.expectedFingerprint && page.expectedFingerprint !== fingerprint)
      throw new AutomationError("revision_conflict")
    const end = Math.min(page.offset + page.limit, members.length)
    return {
      representative,
      members: members.slice(page.offset, end),
      total: members.length,
      offset: page.offset,
      nextOffset: end < members.length ? end : null,
      fingerprint,
    }
  }

  restore(seq: number, expectedFingerprint: string) {
    const role = this.roles().find((value) => value.inputSeq === seq && value.kind === "merged")
    const keeper = role
      ? this.roles().find(
          (value) => value.itemId === role.relatedEntryIds[0] && value.kind === "keeper",
        )
      : undefined
    if (!role || !keeper) throw new AutomationError("invalid_target")
    this.group(keeper.inputSeq, { offset: 0, limit: 1, expectedFingerprint })
    // 恢复只改独立豁免，不改官方已读、标签、旧规则或其他文章。
    this.db
      .prepare("UPDATE content_dedupe_items SET restored=1 WHERE owner_id=? AND item_id=?")
      .run(this.ownerId()!, role.itemId)
    return { roles: this.roles() }
  }
}

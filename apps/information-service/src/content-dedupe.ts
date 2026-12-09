import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"

import type { ArticleRecordSink } from "./article-record-capture"
import { articleRef, recordCommittedArticle } from "./article-record-capture"
import { AutomationError } from "./automation-store"
import type { ContentAutomationPolicy, ReadingGroupRules } from "./content-automation-policy"
import {
  comparableDedupePhotos,
  contentDedupeCoverage,
  insufficientDedupeText,
} from "./content-dedupe-evidence"
import { verifiedXPostId, xPostIdentityFilter, xPostIdentityKey } from "./content-exact-x"
import type { RoundupMaterial } from "./content-roundup-evidence"
import { roundupSourceVersion } from "./content-roundup-evidence"
import type { ContentTag, ContentTagEntry } from "./content-tags"
import { contentTagEligible, contentTagTerms, dedupeMetadataFields } from "./content-tags"
import type { SourceEntry } from "./folo"
import type { ProcessingDuplicateGroup } from "./processing-duplicates"
import type { SemanticDuplicateEvaluation } from "./semantic-dedupe"
import { sqliteWriteTransaction } from "./sqlite-write"

const VERSION = 1
// Stable cache family: previously accepted equal pairs remain valid.
export const CONTENT_DEDUPE_POLICY = "event-equivalent-v1"
// 浏览器签名和官方列表修订均会使已有详细材料失效，读态不进入正文版本。
const materialFields = [
  "materialVersion",
  "url",
  "updatedAt",
  "mediaLength",
  "attachmentsDuration",
] as const
const sameMaterial = (left: string, right: string) =>
  [...materialFields, "roundupMaterial.version"]
    .map((field) => `json_extract(${left},'$.${field}') IS json_extract(${right},'$.${field}')`)
    .join(" AND ")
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
type DedupeEdge = { keep: number; reason: string | null; sameOriginal?: true }
export type ContentDedupeItem = {
  seq: number
  owner: string
  version: string
  entry: ContentTagEntry &
    Pick<SourceEntry, "updatedAt" | "mediaLength" | "attachmentsDuration" | "collected"> & {
      roundupMaterial?: RoundupMaterial
    }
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
  sameOriginal?: true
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
    readonly articleRecord?: ArticleRecordSink,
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
    // 旧结果没有可验证的等价证据，保留历史记录且不重新入队。
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(content_dedupe_pairs)")
        .all()
        .map((row) => row.name),
    )
    if (!columns.has("comparison_policy"))
      db.exec("ALTER TABLE content_dedupe_pairs ADD COLUMN comparison_policy TEXT")
    if (!columns.has("roundup_protected"))
      db.exec(
        "ALTER TABLE content_dedupe_pairs ADD COLUMN roundup_protected INTEGER NOT NULL DEFAULT 0",
      )
    // 仅缓存实际下载和解码成功的图片摘要，原图不落盘。同一序号材料换代后不复用旧证明。
    db.exec(`CREATE TABLE IF NOT EXISTS content_dedupe_photo_hashes(
      seq INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, version TEXT NOT NULL, material_version TEXT NOT NULL, hashes TEXT NOT NULL
    )`)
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
    this.installSameOriginalIndex()
  }

  private installSameOriginalIndex() {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS content_dedupe_x_post ON content_tag_items
        (owner_id,${xPostIdentityKey()},item_id) WHERE ${xPostIdentityFilter()};
      CREATE TABLE IF NOT EXISTS content_dedupe_x_members (
        owner_id TEXT NOT NULL, seq INTEGER NOT NULL, post_id TEXT NOT NULL,
        PRIMARY KEY(owner_id,seq)
      );
      CREATE INDEX IF NOT EXISTS content_dedupe_x_group ON content_dedupe_x_members(owner_id,post_id);
      CREATE TRIGGER IF NOT EXISTS content_dedupe_x_member_insert
        AFTER INSERT ON content_dedupe_x_members BEGIN
        UPDATE content_dedupe_role_revision SET revision=revision+1 WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_dedupe_x_member_update
        AFTER UPDATE OF post_id ON content_dedupe_x_members WHEN OLD.post_id<>NEW.post_id BEGIN
        UPDATE content_dedupe_role_revision SET revision=revision+1 WHERE id=1;
      END;
      -- 短标题镜像也可在标签生成前登记，长标题和已就绪标签已有增量触发器。
      CREATE TRIGGER IF NOT EXISTS content_dedupe_x_short_insert
        AFTER INSERT ON content_tag_items
        WHEN NEW.status<>'ready' AND length(json_extract(NEW.payload,'$.title'))<8
          AND ${xPostIdentityFilter("NEW.identity_key")}
        BEGIN
          INSERT INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1)
          ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1;
        END;
    `)
    for (const change of ["UPDATE", "DELETE"]) {
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS content_dedupe_x_tag_${change.toLowerCase()}
        AFTER ${change} ON content_tag_items WHEN EXISTS (
          SELECT 1 FROM content_dedupe_items i JOIN content_dedupe_x_members x
            ON x.owner_id=i.owner_id AND x.seq=i.seq
          WHERE i.owner_id=OLD.owner_id AND i.source_key=OLD.source_key AND i.item_id=OLD.item_id
        ) BEGIN UPDATE content_dedupe_role_revision SET revision=revision+1 WHERE id=1; END;
      `)
    }
    if (this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='exact-x-v1'").get()) return
    // 历史记录只回填有多个条目 ID 的原帖，以前的已读记录也能显示来源折叠。
    // 不把回填写入语义去重队列，避免启动后为历史文章新增模型调用。
    sqliteWriteTransaction(this.db, () => {
      const groups = this.db
        .prepare(
          `
        SELECT owner_id,${xPostIdentityKey()} AS post_id FROM content_tag_items
        WHERE ${xPostIdentityFilter()}
        GROUP BY owner_id,post_id HAVING COUNT(DISTINCT item_id)>1
      `,
        )
        .all()
      for (const { owner_id, post_id } of groups)
        this.indexSameOriginal(String(owner_id), String(post_id))
      this.db.exec("INSERT INTO content_dedupe_meta VALUES('exact-x-v1')")
    })
  }

  private indexSameOriginal(owner: string, postId: string) {
    const copies = this.db
      .prepare(
        `
      SELECT t.identity_key,t.source_key,t.item_id,i.seq FROM content_tag_items t
      LEFT JOIN content_dedupe_items i USING(owner_id,source_key,item_id)
      WHERE t.owner_id=? AND ${xPostIdentityFilter("t.identity_key")}
        AND ${xPostIdentityKey("t.identity_key")}=?
    `,
      )
      .all(owner, postId)
      .filter((row) => verifiedXPostId(String(row.identity_key)) === postId)
    if (new Set(copies.map((row) => row.item_id)).size < 2) return
    // 绝大多数原帖没有镜像，发现候选时只读身份。需要建立成员序号时才读取完整记录。
    const item = this.db.prepare(
      "SELECT * FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
    )
    const save = this.db.prepare(`
      INSERT INTO content_dedupe_x_members VALUES(?,?,?)
      ON CONFLICT(owner_id,seq) DO UPDATE SET post_id=excluded.post_id
      WHERE content_dedupe_x_members.post_id<>excluded.post_id
    `)
    for (const row of copies) {
      const seq = row.seq ?? this.sync(item.get(owner, row.source_key!, row.item_id!)!).seq
      save.run(owner, seq, postId)
    }
  }

  private installEligibilityQueue() {
    const changed = (old: string, next: string, fields: readonly string[]) =>
      fields
        .map(
          (field) => `json_extract(${old},'$.${field}') IS NOT json_extract(${next},'$.${field}')`,
        )
        .join(" OR ")
    const upsert = `ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET generation=generation+1`
    if (
      !this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='eligibility-tag-v2'").get()
    ) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS content_dedupe_tag_update;
        CREATE TRIGGER content_dedupe_tag_update AFTER UPDATE ON content_tag_items
        WHEN (NEW.status='ready' AND OLD.status<>NEW.status) OR OLD.fingerprint<>NEW.fingerprint
          OR OLD.labels<>NEW.labels OR OLD.read_state IS NOT NEW.read_state OR OLD.published_at<>NEW.published_at
          OR ${changed("OLD.payload", "NEW.payload", ["materialVersion", "roundupMaterial.version", "url", "content", ...dedupeMetadataFields])}
        BEGIN INSERT INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1)
          ${upsert}; END;
        INSERT INTO content_dedupe_meta VALUES('eligibility-tag-v2');
      `)
    }
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get())
      return
    if (
      this.db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key='eligibility-entries-v1'").get()
    )
      return
    const fields = [...dedupeMetadataFields, "content", "originalContent"]
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS content_dedupe_tag_entry_key ON content_tag_items(source_key,item_id);
      CREATE TRIGGER content_dedupe_entry_insert BEFORE INSERT ON entries
      WHEN EXISTS (SELECT 1 FROM content_tag_items t WHERE t.source_key=NEW.source_key AND t.item_id=NEW.id)
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.source_key=NEW.source_key AND e.id=NEW.id
        AND NOT (${changed("e.body", "NEW.body", fields)}))
      BEGIN INSERT INTO content_dedupe_queue
        SELECT owner_id,source_key,item_id,1 FROM content_tag_items
        WHERE source_key=NEW.source_key AND item_id=NEW.id
        ${upsert}; END;
      CREATE TRIGGER content_dedupe_entry_update AFTER UPDATE ON entries
      WHEN EXISTS (SELECT 1 FROM content_tag_items t WHERE t.source_key=NEW.source_key AND t.item_id=NEW.id)
        AND (${changed("OLD.body", "NEW.body", fields)})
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
    const previous = this.db
      .prepare(
        `SELECT version,tag_fingerprint,payload FROM content_dedupe_items
        WHERE owner_id=? AND source_key=? AND item_id=?`,
      )
      .get(row.owner_id!, row.source_key!, row.item_id!)
    const entry = JSON.parse(String(row.payload)) as ContentDedupeItem["entry"]
    const prior = previous && (JSON.parse(String(previous.payload)) as ContentDedupeItem["entry"])
    // 只有与正文相关的修订失效；读态/补标签的变动继续复用已付费结果。
    const version =
      previous &&
      previous.tag_fingerprint === row.fingerprint &&
      prior &&
      entry.roundupMaterial?.version === prior.roundupMaterial?.version &&
      materialFields.every((field) => (entry[field] ?? null) === (prior[field] ?? null))
        ? String(previous.version)
        : digest([
            VERSION,
            row.fingerprint,
            row.labels,
            ...materialFields.map((field) => entry[field] ?? null),
            entry.roundupMaterial?.version ?? null,
          ])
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
    if (!queue.length) return 0
    // 入库已做NFKC；索引键仅归一化分隔标点，仍按完整标题键精确查找。
    const titleRows = this.db.prepare(`SELECT * FROM content_tag_items
      WHERE owner_id=? AND length(json_extract(payload,'$.title'))>=8
        AND ${contentDedupeTitleKeySql()}=? AND read_state=?
        AND published_at>=? AND published_at<=? AND item_id<>?
      ORDER BY published_at DESC,source_key,item_id LIMIT 16`)
    // 只复用当前指纹已核实的同一事件；宽泛主题、旧档案和待判档案不会提供这条候选。
    const eventRows = this.db.prepare(`SELECT i.* FROM content_tag_roundup_profiles origin
      CROSS JOIN content_tag_roundup_profiles p INDEXED BY content_tag_roundup_topic ON p.owner_id=origin.owner_id AND p.topic_id=origin.topic_id
      CROSS JOIN content_tag_items i INDEXED BY content_tag_exact ON i.owner_id=p.owner_id AND i.identity_key=p.identity_key AND i.fingerprint=p.fingerprint
      WHERE origin.owner_id=? AND origin.identity_key=? AND origin.fingerprint=? AND origin.event_state='event'
        AND origin.event_material_version=? AND p.event_material_version=json_extract(i.payload,'$.roundupMaterial.version')
        AND p.event_state='event' AND i.status='ready' AND i.item_id<>? AND i.read_state=?
        AND i.published_at>=? AND i.published_at<=?
      ORDER BY i.published_at DESC,i.source_key,i.item_id LIMIT 16`)
    return sqliteWriteTransaction(this.db, () => {
      let planned = 0
      const indexed = new Set<string>()
      for (const queued of queue) {
        const tag = this.db
          .prepare(
            "SELECT * FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
          )
          .get(owner, queued.source_key!, queued.item_id!)
        const entry = tag ? (JSON.parse(String(tag.payload)) as ContentDedupeItem["entry"]) : null
        const postId = verifiedXPostId(entry?.url)
        if (postId && !indexed.has(postId)) {
          indexed.add(postId)
          this.indexSameOriginal(owner, postId)
        }
        if (tag && entry && contentTagEligible(entry, now)) {
          // 已有综述依赖ready材料库存；未完成标签且没有候选时不额外创建材料行。
          let target = tag.status === "ready" ? this.sync(tag) : null
          const labels =
            tag.status === "ready" ? (JSON.parse(String(tag.labels)) as ContentTag[]) : []
          type Hit = { row: Row; shared: number; exactTitle: boolean; sameEvent?: boolean }
          const found = new Map<string, Hit>()
          const eventVersion = entry.roundupMaterial?.version
          if (tag.status === "ready" && eventVersion) {
            for (const readState of [0, ...(entry.read === false ? [1] : [])]) {
              for (const row of eventRows.all(
                owner,
                tag.identity_key!,
                tag.fingerprint!,
                eventVersion,
                entry.id,
                readState,
                readState === 0 ? "0000-01-01T00:00:00.000Z" : new Date(now - WINDOW).toISOString(),
                new Date(now).toISOString(),
              )) {
                found.set(JSON.stringify([row.source_key, row.item_id]), {
                  row,
                  shared: 0,
                  exactTitle: false,
                  sameEvent: true,
                })
              }
            }
          }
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
                const key = JSON.stringify([row.source_key, row.item_id])
                found.set(key, {
                  ...found.get(key),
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
                ...found.get(key),
                row,
                shared: (found.get(key)?.shared ?? 0) + 1,
                exactTitle: found.get(key)?.exactTitle ?? false,
              })
            }
          }
          const terms = new Set(contentTagTerms(entry.title))
          const score = (value: Hit) =>
            Number(value.exactTitle) * 1_000_000 +
            Number(!!value.sameEvent) * 100_000 +
            value.shared * 1000 +
            contentTagTerms(
              (JSON.parse(String(value.row.payload)) as ContentTagEntry).title,
            ).filter((term) => terms.has(term)).length
          const candidates = [...found.values()]
            .filter(({ row }) => {
              const peer = JSON.parse(String(row.payload)) as ContentTagEntry
              return (
                (!postId || verifiedXPostId(peer.url) !== postId) &&
                (!this.policy || this.policy.allowsPair("dedupe", entry, peer))
              )
            })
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
      return planned
    })
  }

  private current(item: ContentDedupeItem) {
    const row = this.db
      .prepare(
        `SELECT i.*,t.payload AS current_payload,t.read_state AS current_read,t.published_at AS current_published
          FROM content_dedupe_items i JOIN content_tag_items t
      ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
      WHERE i.owner_id=? AND i.seq=? AND i.version=? 
        AND t.fingerprint=i.tag_fingerprint
        AND ${sameMaterial("t.payload", "i.payload")}`,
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
      const postId = verifiedXPostId(left?.entry.url)
      const eligible =
        left &&
        right &&
        left.version === row.left_version &&
        right.version === row.right_version &&
        (!postId || verifiedXPostId(right.entry.url) !== postId) &&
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

  photoHashes(item: ContentDedupeItem): string[] | null {
    if (!item.material || this.ownerId() !== item.owner) return null
    const row = this.db
      .prepare(
        "SELECT hashes FROM content_dedupe_photo_hashes WHERE seq=? AND owner_id=? AND version=? AND material_version=?",
      )
      .get(item.seq, item.owner, item.version, roundupSourceVersion(item.material))
    return row ? (JSON.parse(String(row.hashes)) as string[]) : null
  }

  savePhotoHashes(item: ContentDedupeItem, hashes: string[]) {
    const current = this.current(item)
    if (
      !item.material ||
      !current?.material ||
      this.ownerId() !== item.owner ||
      roundupSourceVersion(current.material) !== roundupSourceVersion(item.material)
    )
      return
    this.db
      .prepare("INSERT OR REPLACE INTO content_dedupe_photo_hashes VALUES(?,?,?,?,?)")
      .run(
        item.seq,
        item.owner,
        item.version,
        roundupSourceVersion(item.material),
        JSON.stringify(hashes),
      )
  }

  // 只有逐图数量、顺序、整图摘要和当前材料均一致时，才能补足这一对的覆盖证据。
  sameVerifiedPhotos(left: ContentDedupeItem, right: ContentDedupeItem) {
    const photos = comparableDedupePhotos(left, right)
    if (!photos) return false
    const a = this.photoHashes(left),
      b = this.photoHashes(right)
    return (
      !!a &&
      !!b &&
      a.length === photos[0].length &&
      b.length === a.length &&
      a.every((hash, index) => /^[a-f0-9]{64}$/u.test(hash) && hash === b[index])
    )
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
  defer(pair: ContentDedupePair, reason = "等待后续批次") {
    const write = this.db
      .prepare(
        "UPDATE content_dedupe_pairs SET status='pending',attempt=NULL WHERE owner_id=? AND pair_key=? AND status='running' AND attempt=?",
      )
      .run(this.ownerId() ?? "", pair.key, pair.attempt)
    if (write.changes)
      recordCommittedArticle(this.db, this.articleRecord, pair.items[0].owner, () => ({
        stage: "semantic_dedupe",
        status: "pending",
        batchId: pair.attempt,
        refs: pair.items.map(({ entry, version }) => articleRef(entry, version)),
        action: "归还尚未提交的候选对",
        reason,
        rule: CONTENT_DEDUPE_POLICY,
      }))
  }

  finish(
    pair: ContentDedupePair,
    evaluation: SemanticDuplicateEvaluation | null,
    stage: "exact_dedupe" | "semantic_dedupe" = "semantic_dedupe",
  ) {
    if (this.ownerId() !== pair.items[0].owner) return
    const [left, right] = pair.items
    // 暂停或缩小规则只撤销当前应用权限，已付费的同版本正文判定仍应缓存供恢复后复用。
    const currentLeft = this.current(left),
      currentRight = this.current(right)
    const valid = Boolean(currentLeft && currentRight)
    const positive =
      valid &&
      evaluation?.status === "decided" &&
      (evaluation.verdict === "equivalent" ||
        (evaluation.verdict === "first_contains_second" &&
          evaluation.keepEntryId === left.entry.id &&
          evaluation.hideEntryId === right.entry.id) ||
        (evaluation.verdict === "second_contains_first" &&
          evaluation.keepEntryId === right.entry.id &&
          evaluation.hideEntryId === left.entry.id)) &&
      evaluation.duplicate &&
      evaluation.confidence >= 0.85
    const keep = pair.items.find((item) => item.entry.id === evaluation?.keepEntryId)
    const hide = pair.items.find((item) => item.entry.id === evaluation?.hideEntryId)
    const currentHide = [currentLeft, currentRight].find((item) => item && item.seq === hide?.seq)
    const currentKeep = [currentLeft, currentRight].find((item) => item && item.seq === keep?.seq)
    // 领取后的官方读态可能变化：只接受原方向，未知读态及已读的拟隐藏方都保留。
    // 写入边界再次核对完整材料，模型方向或读态修正也不能绕过覆盖保护。
    const duplicate = Boolean(
      positive &&
      keep &&
      hide &&
      currentHide?.entry.read === false &&
      currentKeep?.entry.read != null &&
      keep.seq !== hide.seq &&
      ((contentDedupeCoverage(pair.items, keep.entry.id, hide.entry.id) &&
        !pair.items.some((item) => insufficientDedupeText(item.material?.content ?? ""))) ||
        (evaluation?.verdict === "equivalent" &&
          currentLeft &&
          currentRight &&
          this.sameVerifiedPhotos(currentLeft, currentRight))),
    )
    const updated = this.db
      .prepare(
        `UPDATE content_dedupe_pairs SET status=?,duplicate=?,keep_seq=?,hide_seq=?,confidence=?,reason=?,comparison_policy=?,roundup_protected=?,attempt=NULL
      WHERE pair_key=? AND status='running' AND attempt=?`,
      )
      .run(
        !valid ? "obsolete" : (evaluation?.status ?? "failed"),
        Number(duplicate),
        duplicate ? keep!.seq : null,
        duplicate ? hide!.seq : null,
        evaluation?.confidence ?? 0,
        evaluation?.reason ?? null,
        CONTENT_DEDUPE_POLICY,
        Number(
          Boolean(
            duplicate &&
            currentLeft &&
            currentRight &&
            this.policy?.allowsPair("roundups", currentLeft.entry, currentRight.entry),
          ),
        ),
        pair.key,
        pair.attempt,
      )
    // 只登记本次尝试实际更新的记录；已过期的任务不能把后来任务的结果算作自己的。
    if (updated.changes)
      recordCommittedArticle(this.db, this.articleRecord, left.owner, () => ({
        stage,
        status: !valid
          ? "skipped"
          : evaluation?.status === "decided"
            ? "completed"
            : evaluation?.status === "incomplete"
              ? "skipped"
              : "failed",
        batchId: pair.attempt,
        rule: CONTENT_DEDUPE_POLICY,
        refs: pair.items.map(({ entry, version }) => articleRef(entry, version)),
        parsed: {
          pairKey: pair.key,
          status: valid ? (evaluation?.status ?? "failed") : "obsolete",
          duplicate,
          keepEntryId: duplicate ? keep?.entry.id : null,
          hideEntryId: duplicate ? hide?.entry.id : null,
        },
        action: duplicate ? "已记录重复关系及代表原文" : "保留双方原文",
        reason: !valid ? "材料版本已过期" : (evaluation?.reason ?? "执行未取得有效比较结果"),
      }))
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

  private canCollapseSameOriginal(
    hidden: ContentDedupeItem,
    keeper: ContentDedupeItem,
    policy: ReadingGroupRules | undefined,
  ) {
    const postId = verifiedXPostId(hidden.entry.url)
    return Boolean(
      postId &&
      postId === verifiedXPostId(keeper.entry.url) &&
      hidden.entry.id !== keeper.entry.id &&
      hidden.entry.read !== null &&
      keeper.entry.read !== null &&
      (hidden.entry.read || !keeper.entry.read) &&
      !hidden.entry.collected &&
      (!policy ||
        (policy.canCollapseSameOriginal?.(hidden.entry, keeper.entry) ??
          policy.canHide("dedupe", hidden.entry, [hidden.entry, keeper.entry]))),
    )
  }

  private addSameOriginalEdges(
    owner: string,
    policy: ReadingGroupRules | undefined,
    items: Map<number, ContentDedupeItem>,
    restored: Set<number>,
    edges: Map<number, DedupeEdge>,
  ) {
    const groups = new Map<string, ContentDedupeItem[]>()
    // Keep the sparse X mirror index first so SQLite never scans the owner's tag inventory.
    const rows = this.db
      .prepare(
        `
      SELECT x.post_id,i.seq,i.owner_id,i.source_key,i.item_id,i.version,i.restored,
        json_remove(t.payload,'$.content','$.description') AS payload,
        t.read_state,NULL AS material,i.material_status
      FROM content_dedupe_x_members x CROSS JOIN content_dedupe_items i
        ON i.owner_id=x.owner_id AND i.seq=x.seq
      CROSS JOIN content_tag_items t
        ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
      WHERE x.owner_id=? AND t.read_state IN (0,1)
      ORDER BY t.status,t.read_state,t.published_at,t.item_id
    `,
      )
      .all(owner)
    const restoredIds = new Set([...restored].map((seq) => items.get(seq)?.entry.id))
    for (const row of rows) {
      const postId = String(row.post_id)
      const item = this.item(row)
      if (verifiedXPostId(item.entry.url) !== postId) continue
      item.entry.read = row.read_state === 1
      items.set(item.seq, item)
      if (row.restored === 1) {
        restored.add(item.seq)
        restoredIds.add(item.entry.id)
      }
      const group = groups.get(postId) ?? []
      group.push(item)
      groups.set(postId, group)
    }
    // 当前未读优先成为代表，已读镜像和手动恢复状态不随折叠改写。
    for (const group of groups.values()) {
      group.sort(
        (a, b) =>
          Number(a.entry.read) - Number(b.entry.read) ||
          Number(Boolean(b.entry.collected)) - Number(Boolean(a.entry.collected)) ||
          a.entry.publishedAt.localeCompare(b.entry.publishedAt) ||
          a.entry.id.localeCompare(b.entry.id),
      )
      const keepers: ContentDedupeItem[] = []
      for (const item of group) {
        // 恢复一条镜像只让它重新可见，不能由它接替代表再藏起另一条。
        if (restoredIds.has(item.entry.id)) continue
        const keep = keepers.find((candidate) =>
          this.canCollapseSameOriginal(item, candidate, policy),
        )
        if (keep) edges.set(item.seq, { keep: keep.seq, reason: "同一 X 原帖", sameOriginal: true })
        else keepers.push(item)
      }
    }
  }

  /** 角色只读取当前有效的独立关系；人工恢复优先，包含链必须最终指向可见代表。 */
  private projection(policy: ReadingGroupRules | undefined) {
    const owner = this.ownerId()
    const items = new Map<number, ContentDedupeItem>()
    const restored = new Set<number>()
    const edges = new Map<number, DedupeEdge>()
    if (!owner) return { items, restored, edges }
    const rows = this.db
      .prepare(
        `WITH candidates(seq) AS (
          SELECT left_seq FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1 AND comparison_policy=?
          UNION SELECT right_seq FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1 AND comparison_policy=?
          UNION SELECT seq FROM content_dedupe_items WHERE owner_id=? AND restored=1
        )
        SELECT i.seq,i.owner_id,i.source_key,i.item_id,i.version,i.restored,
          json_remove(t.payload,'$.content','$.description') AS payload,NULL AS material,i.material_status
        FROM candidates c CROSS JOIN content_dedupe_items i ON i.seq=c.seq
        CROSS JOIN content_tag_items t
          ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
        WHERE i.owner_id=? AND t.fingerprint=i.tag_fingerprint
          AND ${sameMaterial("t.payload", "i.payload")}
        ORDER BY i.seq`,
      )
      .all(owner, CONTENT_DEDUPE_POLICY, owner, CONTENT_DEDUPE_POLICY, owner, owner)
    for (const row of rows) {
      items.set(Number(row.seq), this.item(row))
      if (row.restored === 1) restored.add(Number(row.seq))
    }
    this.addSameOriginalEdges(owner, policy, items, restored, edges)
    const pairs = this.db
      .prepare(
        "SELECT * FROM content_dedupe_pairs WHERE owner_id=? AND duplicate=1 AND comparison_policy=? AND status='decided' ORDER BY confidence DESC,updated_at,pair_key",
      )
      .all(owner, CONTENT_DEDUPE_POLICY)
    for (const pair of pairs) {
      const left = items.get(Number(pair.left_seq)),
        right = items.get(Number(pair.right_seq))
      const keep = Number(pair.keep_seq),
        hide = Number(pair.hide_seq)
      const postId = verifiedXPostId(left?.entry.url)
      if (
        !left ||
        !right ||
        left.version !== pair.left_version ||
        right.version !== pair.right_version ||
        (postId && postId === verifiedXPostId(right.entry.url)) ||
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
        edge.sameOriginal
          ? !this.canCollapseSameOriginal(hidden, keeper, policy)
          : policy &&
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
        ...(edge.sameOriginal && { sameOriginal: true }),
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
    const owner = this.ownerId()
    const key = JSON.stringify([
      owner,
      this.policy?.dedupeRoleVersion?.() ?? this.policy?.version(),
      owner &&
      this.db.prepare("SELECT 1 FROM content_dedupe_x_members WHERE owner_id=? LIMIT 1").get(owner)
        ? this.policy?.sameOriginalRoleVersion?.()
        : null,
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

  currentSameOriginalGroup(owner: string, sourceKey: string, id: string) {
    // 单篇先按来源和条目命中镜像索引。只有真实镜像才需要读取当前规则与手工恢复后的列表角色。
    const member = this.db
      .prepare(
        `SELECT x.seq,x.post_id FROM content_dedupe_items i JOIN content_dedupe_x_members x
         ON x.owner_id=i.owner_id AND x.seq=i.seq WHERE i.owner_id=? AND i.source_key=? AND i.item_id=?`,
      )
      .get(owner, sourceKey, id)
    if (!member || owner !== this.ownerId()) return null
    const roles = this.roles()
    const selected = roles.find((role) => role.inputSeq === member.seq)
    if (!selected || (selected.kind !== "keeper" && !selected.sameOriginal)) return null
    const keepId = selected.kind === "keeper" ? id : selected.relatedEntryIds[0]
    const keeper = roles.find((role) => role.itemId === keepId && role.kind === "keeper")
    if (!keeper) return null

    // 只列实际折叠到该代表的同帖来源；同一代表的其他语义重复项由各自的比较记录说明。
    const folded = new Set(
      roles
        .filter((role) => role.sameOriginal && role.relatedEntryIds[0] === keepId)
        .map((role) => role.inputSeq),
    )
    const rows = this.db
      .prepare(
        `SELECT i.seq,i.source_key,i.item_id FROM content_dedupe_x_members x JOIN content_dedupe_items i
         ON i.owner_id=x.owner_id AND i.seq=x.seq WHERE x.owner_id=? AND x.post_id=? ORDER BY i.seq`,
      )
      .all(owner, member.post_id!)
      .filter((row) => folded.has(Number(row.seq)))
    if (!rows.length) return null
    const representative = this.db
      .prepare("SELECT source_key,item_id FROM content_dedupe_items WHERE owner_id=? AND seq=?")
      .get(owner, keeper.inputSeq)!
    const ref = (row: Row) => ({ id: String(row.item_id), sourceKey: String(row.source_key) })
    return {
      postId: String(member.post_id),
      role: selected.kind,
      representative: ref(representative),
      foldedCount: rows.length,
      foldedSources: rows.slice(0, 40).map(ref),
    }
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

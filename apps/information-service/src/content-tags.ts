import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"

import { z } from "zod"

import type { ArticleRecordSink } from "./article-record-capture"
import { articleRef, recordCommittedArticle } from "./article-record-capture"
import type { ArticleRecordRef, ArticleRecordWrite } from "./article-records-journal"
import type { ContentAutomationPolicy } from "./content-automation-policy"
import { ContentOriginalReads } from "./content-original-reads"
import type { ReadingEvidence } from "./content-reading-evidence"
import { readingEvidence } from "./content-reading-evidence"
import { readingLabelPresetMatches, readingLabelQuote } from "./content-reading-labels"
import type {
  BoundEvent,
  ConfirmedRoundupBasis,
  ContentRoundupClassification,
  ContentRoundupEntity,
} from "./content-roundup-classification"
import { ContentRoundupProfiles } from "./content-roundup-classification"
import type { RoundupMaterial } from "./content-roundup-evidence"
import {
  groundedRoundupEvent,
  roundupEventSeed,
  roundupMaterial,
  roundupSourceVersion,
} from "./content-roundup-evidence"
import type { SourceEntry } from "./folo"
import { sourceText } from "./service"
import { sqliteWriteTransaction } from "./sqlite-write"

export const CONTENT_TAG_VERSION = 1
export const CONTENT_TAG_BATCH_SIZE = 8
export const CONTENT_TAG_WAVE_BATCHES = 5
export const CONTENT_TAG_READ_WINDOW_MS = 48 * 60 * 60 * 1000
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const text = (value: string) => value.normalize("NFKC").replaceAll(/\s+/gu, " ").trim()
const nameKey = (value: string) =>
  text(value)
    .toLowerCase()
    .replaceAll(/[\p{P}\s]+/gu, "")

// 仅替换标签结尾同义的事件动作，主体和「传闻」「核实」等限定仍参与精确匹配。
const deathEventVerbs = ["逝世", "去世", "离世", "辞世"]
function equivalentNameKeys(key: string) {
  const ending = deathEventVerbs.find((verb) => key.endsWith(verb) && key.length > verb.length)
  return ending ? deathEventVerbs.map((verb) => key.slice(0, -ending.length) + verb) : []
}

// 在途旧 ID、历史命名及已付费的结果缓存都在同一次索引查询中解析到规范标签。
const resolvedLabelSql = `SELECT c.id,c.name FROM content_tag_labels l
  LEFT JOIN content_tag_aliases a ON a.owner_id=l.owner_id AND a.label_id=l.id
  JOIN content_tag_labels c ON c.owner_id=l.owner_id AND c.id=coalesce(a.canonical_id,l.id)`

export const contentTagEntrySchema = z
  .object({
    id: z.string().min(1).max(300),
    sourceKey: z.string().regex(/^(?:feed|list|inbox)\/[^/\s]+$/u),
    title: z.string().max(2000),
    url: z.string().max(4000).nullable(),
    publishedAt: z.iso.datetime({ offset: true }),
    read: z.boolean().nullable(),
    description: z.string().max(10000).nullable(),
    content: z.string().max(200000).nullable().optional(),
    // 完整材料的轻量版本独立于标签片段，正文尾部变化只使去重失效。
    materialVersion: z.string().max(100).nullable().optional(),
  })
  .strict()
export type ContentTagEntry = z.infer<typeof contentTagEntrySchema>
export const dedupeMetadataFields = [
  "author",
  "language",
  "collected",
  "feedId",
  "feedKind",
  "mediaLength",
  "attachmentsDuration",
  "updatedAt",
] as const

type IndexedTagEntry = ContentTagEntry &
  Pick<
    SourceEntry,
    | "author"
    | "insertedAt"
    | "language"
    | "collected"
    | "feedId"
    | "feedKind"
    | "mediaLength"
    | "attachmentsDuration"
    | "updatedAt"
  > & { previewBased?: boolean; roundupMaterial?: RoundupMaterial }
type IncomingTagEntry = IndexedTagEntry & { roundupSource?: SourceEntry }
// 有些订阅在正文同步时只返回原来的简介；它没有增加标签证据。
function tagEvidenceContent(entry: IndexedTagEntry): string {
  if (entry.previewBased || !entry.content) return ""
  const description = entry.description ?? ""
  if (entry.content === description) return ""
  if (/[<&]/u.test(description) && entry.content === text(sourceText(description))) return ""
  return entry.content
}

function tagFingerprint(
  entry: IndexedTagEntry,
  oldFingerprint?: string,
  previous?: IndexedTagEntry,
) {
  const evidence = tagEvidenceContent(entry)
  // 兼容已有的重复简介指纹。已有标签、在途结果和材料签名都不用迁移。
  if (
    oldFingerprint &&
    previous?.content &&
    !previous.previewBased &&
    !evidence &&
    previous.title === entry.title &&
    previous.description === entry.description &&
    !tagEvidenceContent(previous) &&
    oldFingerprint ===
      hash([CONTENT_TAG_VERSION, previous.title, previous.description, previous.content])
  )
    return oldFingerprint
  return hash([CONTENT_TAG_VERSION, entry.title, entry.description, evidence])
}

export const contentTagRequestSchema = z
  .object({ entries: z.array(contentTagEntrySchema).max(50) })
  .strict()
export const contentTagRefsSchema = z
  .array(contentTagEntrySchema.pick({ id: true, sourceKey: true }))
  .max(100)
export type ContentTag = { id: string; name: string; kind?: "person" | "organization" }
const readingLabelName = z.string().trim().min(1).max(32)
export const readingLabelSelection = z
  .object({
    presets: readingLabelPresetMatches.optional(),
    primary: readingLabelName.nullable(),
    detail: z.object({ name: readingLabelName, quote: readingLabelQuote }).strict().nullable(),
  })
  .strict()
type ReadingLabelSelection = z.infer<typeof readingLabelSelection>

// Presets take precedence once grounded in the material. The free-form path also supports older replies.
function selectReadingLabels(
  owner: string,
  choice: ReadingLabelSelection,
  entities: readonly string[],
  material: () => readonly string[],
): ContentTag[] {
  const reserved = new Set(entities.map(nameKey).filter(Boolean))
  const result: ContentTag[] = []
  const add = (raw: string) => {
    const name = text(raw)
    const key = nameKey(name)
    if (!key || reserved.has(key)) return
    reserved.add(key)
    result.push({ id: `ctv_${hash([owner, key]).slice(0, 24)}`, name })
  }
  let parts: string[] | undefined
  const supported = (quote: string) => {
    const literal = text(quote)
    parts ??= material().map(text)
    return !literal.includes("[…]") && parts.some((part) => part.includes(literal))
  }
  for (const match of choice.presets ?? []) {
    if (supported(match.quote)) add(match.name)
  }
  if (result.length) return result

  if (choice.primary) add(choice.primary)
  if (result.length && choice.detail && supported(choice.detail.quote)) add(choice.detail.name)
  return result
}

// Explicitly empty display labels are not the same as a legacy result without display labels.
export function storedContentTagDisplayLabels(
  stored: SQLOutputValue | undefined,
  narrow: ContentTag[],
  entities: ContentTag[],
): ContentTag[] {
  return stored == null
    ? contentTagDisplayLabels(narrow, entities)
    : (JSON.parse(String(stored)) as ContentTag[])
}

// Legacy entity chips remain readable without reprocessing old entries.
export function contentTagDisplayLabels(
  narrow: ContentTag[],
  entities: ContentTag[],
): ContentTag[] {
  const names = new Set(narrow.map((label) => nameKey(label.name)))
  const labels = [...narrow]
  for (const entity of entities) {
    const key = nameKey(entity.name)
    if (!names.has(key)) {
      labels.push(entity)
      names.add(key)
    }
  }
  return labels
}
// 候选语境只供后台模型核验，不改变客户端文章标签的数据结构。
export type ContentTagCandidate = ContentTag & {
  examples: { title: string; publishedAt: string; description: string }[]
}
type Status = "pending" | "running" | "ready" | "failed" | "missing" | "excluded"
type EventState = "event" | "pending" | "none"
export type ContentTagView = {
  id: string
  sourceKey: string
  status: Status
  labels: ContentTag[]
  roundupState?: EventState
}
export type ContentTagJob = {
  owner: string
  attempt: string
  fingerprint: string
  identity: string
  entry: ContentTagEntry
  roundupMaterial?: RoundupMaterial
  queuedAt?: number
  claimedAt?: number
  retryAt?: number
}

// 只给确认未发出请求的同一正文两次补领机会，历史失败没有默认补领资格。
const SAFE_RETRY_BACKOFF = [5 * 60_000, 30 * 60_000] as const
const SAFE_RETRY_INTERVAL = 15 * 60_000

// 词项倒排只负责召回少量候选；模型仍须确认标签是否描述同一事件或实际问题。
export function contentTagTerms(value: string): string[] {
  const words =
    text(value)
      .toLowerCase()
      .match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? []
  return [
    ...new Set(
      words.flatMap((word) =>
        /^[a-z0-9]+$/u.test(word)
          ? [word]
          : word.length === 1
            ? [word]
            : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)),
      ),
    ),
  ].slice(0, 128)
}

export function contentTagEligible(
  entry: Pick<ContentTagEntry, "read" | "publishedAt">,
  now: number,
) {
  const published = Date.parse(entry.publishedAt)
  return (
    published <= now &&
    (entry.read === false || (entry.read === true && published >= now - CONTENT_TAG_READ_WINDOW_MS))
  )
}

export class ContentTagStore {
  readonly originalReads: ContentOriginalReads
  private readonly roundupProfiles: ContentRoundupProfiles
  private scopeVersion = ""
  private scopeCursor: number | null = 0

  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly policy?: ContentAutomationPolicy,
    private readonly cachedOriginal?: (sourceKey: string, id: string) => SourceEntry | null,
    confirmedBasis?: ConfirmedRoundupBasis,
    readonly articleRecord?: ArticleRecordSink,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_tag_completed_labels (
        owner_id TEXT NOT NULL,identity_key TEXT NOT NULL,fingerprint TEXT NOT NULL,labels TEXT NOT NULL,
        PRIMARY KEY(owner_id,identity_key,fingerprint)
      );
      CREATE TABLE IF NOT EXISTS content_tag_items (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, identity_key TEXT NOT NULL, payload TEXT NOT NULL,
        published_at TEXT NOT NULL, read_state INTEGER, status TEXT NOT NULL,
        labels TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, attempt TEXT,
        PRIMARY KEY(owner_id,source_key,item_id)
      );
      CREATE INDEX IF NOT EXISTS content_tag_queue ON content_tag_items(owner_id,status,updated_at);
      CREATE INDEX IF NOT EXISTS content_tag_oldest_pending ON content_tag_items(owner_id,status,read_state,published_at,item_id);
      CREATE INDEX IF NOT EXISTS content_tag_exact ON content_tag_items(owner_id,identity_key,fingerprint,status);
      CREATE TABLE IF NOT EXISTS content_tag_display_labels (
        owner_id TEXT NOT NULL, identity_key TEXT NOT NULL, fingerprint TEXT NOT NULL, labels TEXT NOT NULL,
        PRIMARY KEY(owner_id,identity_key,fingerprint)
      );
      CREATE TABLE IF NOT EXISTS content_tag_safe_retries (
        owner_id TEXT NOT NULL, identity_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
        failure_count INTEGER NOT NULL, retry_at INTEGER,
        PRIMARY KEY(owner_id,identity_key,fingerprint)
      );
      CREATE INDEX IF NOT EXISTS content_tag_safe_retries_due ON content_tag_safe_retries(owner_id,retry_at)
        WHERE retry_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS content_tag_safe_retry_budget (
        owner_id TEXT PRIMARY KEY, next_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS content_tag_labels (
        owner_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
        PRIMARY KEY(owner_id,id), UNIQUE(owner_id,name_key)
      );
      CREATE TABLE IF NOT EXISTS content_tag_aliases (
        owner_id TEXT NOT NULL,label_id TEXT NOT NULL,canonical_id TEXT NOT NULL,
        PRIMARY KEY(owner_id,label_id),CHECK(label_id<>canonical_id)
      );
      CREATE TABLE IF NOT EXISTS content_tag_terms (
        owner_id TEXT NOT NULL, term TEXT NOT NULL, label_id TEXT NOT NULL,
        PRIMARY KEY(owner_id,term,label_id)
      );
      CREATE TABLE IF NOT EXISTS content_tag_members (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL,
        label_id TEXT NOT NULL, read_state INTEGER, published_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_key,item_id,label_id)
      );
      CREATE INDEX IF NOT EXISTS content_tag_reference ON content_tag_members(owner_id,label_id,read_state,published_at);
      CREATE TABLE IF NOT EXISTS content_tag_runs (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        status TEXT NOT NULL, item_count INTEGER NOT NULL, model TEXT, duration_ms INTEGER, usage TEXT
      );
    `)
    this.roundupProfiles = new ContentRoundupProfiles(db, contentTagTerms, confirmedBasis)
    this.originalReads = new ContentOriginalReads(
      db,
      (entry, now) =>
        contentTagEligible(entry, now) &&
        Boolean(entry.title || entry.description || entry.content) &&
        this.canPrepare(entry),
    )
  }

  private row(owner: string, sourceKey: string, id: string) {
    return this.db
      .prepare("SELECT * FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?")
      .get(owner, sourceKey, id)
  }

  query(refs: readonly Pick<ContentTagEntry, "id" | "sourceKey">[]): ContentTagView[] {
    const owner = this.ownerId()
    // 原文接口按当前指纹附上实体；标签成员表仍仅包含去重和综述所需的一至两个窄标签。
    const lookup = this.db
      .prepare(`SELECT i.status,i.labels,i.payload,p.entity_labels,d.labels AS display_labels,
      CASE WHEN p.event_state IN ('event','none') AND p.event_material_version IS NOT json_extract(i.payload,'$.roundupMaterial.version')
        THEN 'pending' ELSE p.event_state END AS event_state
      FROM content_tag_items i LEFT JOIN content_tag_roundup_profiles p
      USING(owner_id,identity_key,fingerprint) LEFT JOIN content_tag_display_labels d
      USING(owner_id,identity_key,fingerprint) WHERE i.owner_id=? AND i.source_key=? AND i.item_id=?`)
    return refs.map(({ id, sourceKey }) => {
      const row = owner ? lookup.get(owner, sourceKey, id) : undefined
      const excluded =
        !!row &&
        this.policy &&
        !(
          this.policy.allowsPublished?.(
            "tags",
            JSON.parse(String(row.payload)) as ContentTagEntry,
          ) ?? this.policy.allows("tags", JSON.parse(String(row.payload)) as ContentTagEntry)
        )
      const labels: ContentTag[] = !excluded && row ? JSON.parse(String(row.labels)) : []
      const entities: ContentTag[] =
        !excluded && row?.status === "ready" && row.entity_labels
          ? JSON.parse(String(row.entity_labels))
          : []
      return {
        id,
        sourceKey,
        status: excluded ? "excluded" : row ? (String(row.status) as Status) : "missing",
        labels: storedContentTagDisplayLabels(
          !excluded && row?.status === "ready" ? row.display_labels : null,
          labels,
          entities,
        ),
        ...(!excluded &&
          row?.status === "ready" &&
          row.event_state && { roundupState: row.event_state as EventState }),
      }
    })
  }

  // 官方详情在打标之后才到达也须即时校验。只定点刷新已有材料，无历史扫描或模型重排。
  observeRoundupOriginal(source: SourceEntry) {
    const owner = this.ownerId()
    if (!owner || !source.content) return
    const row = this.row(owner, source.sourceKey, source.id)
    if (!row || !["ready", "running", "pending"].includes(String(row.status))) return
    const entry = JSON.parse(String(row.payload)) as IndexedTagEntry
    const version = roundupSourceVersion(source)
    const aligned =
      source.url === entry.url &&
      Date.parse(source.publishedAt) === Date.parse(entry.publishedAt) &&
      text(source.title).slice(0, 500) === entry.title &&
      (!entry.updatedAt || entry.updatedAt === source.updatedAt)
    if (aligned && entry.roundupMaterial?.version === version && entry.roundupMaterial.spans) return
    const material = aligned ? roundupMaterial(source, version) : undefined
    if (
      entry.roundupMaterial?.version === material?.version &&
      Boolean(entry.roundupMaterial?.spans) === Boolean(material?.spans)
    )
      return
    entry.roundupMaterial = material
    this.db
      .prepare(
        "UPDATE content_tag_items SET payload=? WHERE owner_id=? AND source_key=? AND item_id=?",
      )
      .run(JSON.stringify(entry), owner, entry.sourceKey, entry.id)
  }

  prefetchCapacity() {
    const owner = this.ownerId()
    if (!owner) return 0
    // 提前备三波模型任务；已经处理的文章不算库存，列表提交的在途任务也占用预算。
    const limit = CONTENT_TAG_BATCH_SIZE * CONTENT_TAG_WAVE_BATCHES * 3
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM (SELECT 1 FROM content_tag_items
        WHERE owner_id=? AND status IN ('pending','running') LIMIT ?)`,
      )
      .get(owner, limit)
    return limit - Number(row?.n ?? 0)
  }

  prefetchUnread(entries: readonly SourceEntry[], now = Date.now(), maxItems = entries.length) {
    const owner = this.ownerId()
    if (!owner || !entries.length || maxItems <= 0) return { checked: 0, queued: 0 }
    const reused: ArticleRecordRef[] = []
    const result = sqliteWriteTransaction(this.db, () => {
      // 选取与写入使用同一数据库快照，前台并发入队也不能使后台再越过库存上限。
      const inputs: IncomingTagEntry[] = entries
        .slice(0, Math.min(maxItems, this.prefetchCapacity()))
        .map((entry) => ({
          id: entry.id,
          sourceKey: entry.sourceKey,
          title: entry.title,
          url: entry.url,
          publishedAt: entry.publishedAt,
          insertedAt: entry.insertedAt,
          read: entry.read,
          description: entry.description,
          content: null,
          previewBased: true,
          // 直接利用未读页随附的官方原文，标签缓存仍按原有简介指纹复用。
          roundupSource: entry.content ? entry : undefined,
          author: entry.author,
          language: entry.language,
          collected: entry.collected,
          feedId: entry.feedId,
          feedKind: entry.feedKind,
          mediaLength: entry.mediaLength,
          attachmentsDuration: entry.attachmentsDuration,
          updatedAt: entry.updatedAt,
        }))
      const queued = this.saveEntries(owner, inputs, now, reused)
      return { checked: inputs.length, queued }
    })
    this.recordTagReuse(owner, reused)
    return result
  }

  enqueue(entries: readonly IndexedTagEntry[], now = Date.now()) {
    const owner = this.ownerId()
    if (!owner) return []
    const reused: ArticleRecordRef[] = []
    this.saveEntries(owner, entries, now, reused)
    this.recordTagReuse(owner, reused)
    return this.query(entries)
  }

  private recordTagReuse(owner: string, refs: ArticleRecordRef[]) {
    // 复用只归入实际展示标签的来源版本，不给镜像条目复制一次模型调用。
    for (let offset = 0; offset < refs.length; offset += 40) {
      recordCommittedArticle(this.db, this.articleRecord, owner, () => ({
        stage: "tags",
        status: "completed",
        rule: "content-tags",
        version: String(CONTENT_TAG_VERSION),
        action: "复用同一原文版本的已存标签",
        refs: refs.slice(offset, offset + 40),
      }))
    }
  }

  private saveEntries(
    owner: string,
    entries: readonly IncomingTagEntry[],
    now: number,
    reused: ArticleRecordRef[],
  ) {
    if (!entries.length) return 0
    return sqliteWriteTransaction(this.db, () => {
      let queued = 0
      for (const { roundupSource, ...incoming } of entries) {
        const old = this.row(owner, incoming.sourceKey, incoming.id)
        const previous = old ? (JSON.parse(String(old.payload)) as IndexedTagEntry) : undefined
        const officialRead = this.originalReads.known(owner, incoming.sourceKey, incoming.id)
        // 列表没有正文时保留已缓存材料，不能因切回列表反复使完整版本失效。
        const entry: IndexedTagEntry = {
          ...previous,
          ...incoming,
          // 列表和预取可能缓冲了旧页；材料可复用，读态沿用最近一次官方核对。
          read: officialRead === undefined ? incoming.read : officialRead,
          publishedAt: new Date(incoming.publishedAt).toISOString(),
          insertedAt: incoming.insertedAt ?? previous?.insertedAt,
          title: text(incoming.title).slice(0, 500),
          description: text(incoming.description ?? "").slice(0, 1000),
          content: incoming.content
            ? text(sourceText(incoming.content)).slice(0, 2500)
            : (previous?.content ?? ""),
          materialVersion: incoming.materialVersion ?? previous?.materialVersion,
        }
        // 预取本来就以标题和简介打标签。打开文章后的全文补齐只更新去重材料，
        // 标题/简介没变时复用已有标签和在途任务，避免为同一篇再付一次标签费。
        entry.previewBased =
          (!old && incoming.previewBased === true) ||
          (!!previous?.previewBased &&
            previous.title === entry.title &&
            previous.description === entry.description &&
            !(old?.status === "failed" && !!incoming.content))
        const fingerprint = tagFingerprint(
          entry,
          old ? String(old.fingerprint) : undefined,
          previous,
        )
        let identity = `${entry.sourceKey}/${entry.id}`
        if (entry.url) {
          try {
            const url = new URL(entry.url)
            url.hash = ""
            for (const key of [...url.searchParams.keys()])
              if (/^utm_|^(?:fbclid|gclid)$/iu.test(key)) url.searchParams.delete(key)
            url.searchParams.sort()
            if (url.pathname !== "/") identity = url.toString()
          } catch {
            /* 非标准链接沿用来源身份。 */
          }
        }
        const read = entry.read === null ? null : Number(entry.read)
        const eligible =
          contentTagEligible(entry, now) &&
          Boolean(entry.title || entry.description || entry.content) &&
          this.canPrepare(entry)
        // 只有官方完整材料能作事件归属凭据。客户端 5000 字截取或列表简介只供既有标签使用。
        const sameSource =
          previous &&
          old?.identity_key === identity &&
          previous.title === entry.title &&
          previous.description === entry.description &&
          previous.publishedAt === entry.publishedAt &&
          previous.updatedAt === entry.updatedAt &&
          previous.materialVersion === entry.materialVersion
        const retained = sameSource ? previous.roundupMaterial : undefined
        let material = retained
        if (
          eligible &&
          (roundupSource || !sameSource || (!retained?.spans && old?.status === "pending"))
        ) {
          const cached = roundupSource ?? this.cachedOriginal?.(entry.sourceKey, entry.id)
          if (
            cached &&
            cached.id === entry.id &&
            cached.sourceKey === entry.sourceKey &&
            cached.url === entry.url &&
            Date.parse(cached.publishedAt) === Date.parse(entry.publishedAt) &&
            text(cached.title).slice(0, 500) === entry.title &&
            (!entry.updatedAt || cached.updatedAt === entry.updatedAt) &&
            (!incoming.content || cached.content?.startsWith(incoming.content))
          ) {
            const version = roundupSourceVersion(cached)
            material =
              retained?.version === version && retained.spans
                ? retained
                : roundupMaterial(cached, version)
          } else if (roundupSource || !sameSource) material = undefined
        }
        entry.roundupMaterial = material
        if (old?.fingerprint === fingerprint && old.identity_key === identity) {
          // 读态只更新资格和关联索引，不进入模型缓存指纹，也不重置失败尝试。
          if (
            old.read_state !== read ||
            old.published_at !== entry.publishedAt ||
            previous?.materialVersion !== entry.materialVersion ||
            previous?.content !== entry.content ||
            previous?.roundupMaterial?.version !== material?.version ||
            Boolean(previous?.roundupMaterial?.spans) !== Boolean(material?.spans) ||
            dedupeMetadataFields.some((field) => previous?.[field] !== entry[field]) ||
            (incoming.previewBased === true && String(old.payload) !== JSON.stringify(entry)) ||
            (eligible && old.status === "missing")
          ) {
            this.db
              .prepare(
                `UPDATE content_tag_items SET read_state=?,published_at=?,payload=?,
                  updated_at=CASE WHEN status='missing' AND ? THEN ? ELSE updated_at END,
                  status=CASE WHEN status='missing' AND ? THEN 'pending' ELSE status END
                  WHERE owner_id=? AND source_key=? AND item_id=?`,
              )
              .run(
                read,
                entry.publishedAt,
                JSON.stringify(entry),
                Number(eligible),
                now,
                Number(eligible),
                owner,
                entry.sourceKey,
                entry.id,
              )
            this.db
              .prepare(
                "UPDATE content_tag_members SET read_state=?,published_at=? WHERE owner_id=? AND source_key=? AND item_id=?",
              )
              .run(read, entry.publishedAt, owner, entry.sourceKey, entry.id)
          }
          if (eligible && old.status === "missing") queued++
          continue
        }
        // 一次查询确认旧成果或已有补领记录；镜像不能绕开同一正文的限额。
        const prior = this.db
          .prepare(
            `SELECT
              (SELECT labels FROM content_tag_items WHERE owner_id=:owner AND identity_key=:identity AND fingerprint=:fingerprint AND status='ready' LIMIT 1) AS labels,
              EXISTS(SELECT 1 FROM content_tag_safe_retries WHERE owner_id=:owner AND identity_key=:identity AND fingerprint=:fingerprint) AS tracked`,
          )
          .get({ ":owner": owner, ":identity": identity, ":fingerprint": fingerprint })
        const status = prior?.labels
          ? "ready"
          : prior?.tracked
            ? "failed"
            : eligible
              ? "pending"
              : "missing"
        // 只计入本次新增的待处理项，避免旧缓存或已有任务提前耗尽本轮预算。
        if (status === "pending" && old?.status !== "pending" && old?.status !== "running") queued++
        const labels = String(prior?.labels ?? "[]")
        this.db
          .prepare(
            `INSERT INTO content_tag_items VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)
          ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET fingerprint=excluded.fingerprint,identity_key=excluded.identity_key,payload=excluded.payload,published_at=excluded.published_at,read_state=excluded.read_state,status=excluded.status,labels=excluded.labels,updated_at=excluded.updated_at,attempt=NULL`,
          )
          .run(
            owner,
            entry.sourceKey,
            entry.id,
            fingerprint,
            identity,
            JSON.stringify(entry),
            entry.publishedAt,
            read,
            status,
            labels,
            now,
          )
        if (
          !old &&
          officialRead === undefined &&
          Date.parse(entry.publishedAt) < now - CONTENT_TAG_READ_WINDOW_MS
        )
          this.originalReads.requireCheck(owner, entry.sourceKey, entry.id)
        const storedLabels = JSON.parse(labels) as ContentTag[]
        this.setMembers(owner, entry, storedLabels)
        if (this.articleRecord && status === "ready")
          reused.push({ ...articleRef(entry, fingerprint), parsed: { labels: storedLabels } })
      }
      return queued
    })
  }

  candidates(jobs: readonly ContentTagJob[], now = Date.now()): ContentTagCandidate[] {
    const owner = this.ownerId()
    if (!owner || !jobs.length) return []
    const terms = [
      ...new Set(
        jobs.flatMap(({ entry }) =>
          contentTagTerms(`${entry.title} ${entry.description ?? ""}`).slice(0, 32),
        ),
      ),
    ].slice(0, 256)
    // 资格在 LIMIT 之前筛选：未读无时间限制，已读按发布时间回溯48小时，未知不参加。
    const labels = this.db
      .prepare(
        `SELECT l.id,l.name,COUNT(*) AS score FROM content_tag_terms t
      JOIN content_tag_labels l ON l.owner_id=t.owner_id AND l.id=t.label_id
      WHERE t.owner_id=? AND t.term IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM content_tag_members m WHERE m.owner_id=t.owner_id AND m.label_id=t.label_id
        AND (m.read_state=0 OR (m.read_state=1 AND m.published_at>=?)))
      GROUP BY l.id ORDER BY score DESC,l.id LIMIT 40`,
      )
      .all(owner, JSON.stringify(terms), new Date(now - CONTENT_TAG_READ_WINDOW_MS).toISOString())
      .map((row) => ({ id: String(row.id), name: String(row.name) }))
    // 每个候选只取两条合格原文的短片段，避免只凭旧标签名猜测事实阶段或扫描完整正文。
    const examples = this.db.prepare(`SELECT
      i.identity_key,i.fingerprint,json_extract(i.payload,'$.title') AS title,i.published_at AS published_at,
      substr(COALESCE(json_extract(i.payload,'$.description'),''),1,300) AS description
      FROM content_tag_members m JOIN content_tag_items i
        ON i.owner_id=m.owner_id AND i.source_key=m.source_key AND i.item_id=m.item_id
      WHERE m.owner_id=? AND m.label_id=?
        AND m.read_state=? AND m.published_at>=? AND m.published_at<=?
      ORDER BY m.published_at DESC,m.item_id LIMIT 8`)
    const cutoff = new Date(now - CONTENT_TAG_READ_WINDOW_MS).toISOString()
    return labels.map((label) => {
      // 已读与未读分别使用资格索引取最多八项，再在有限集合中去重，避免大主题全量分组扫描。
      const rows = [0, 1]
        .flatMap((read) =>
          examples.all(
            owner,
            label.id,
            read,
            read ? cutoff : "0000-01-01T00:00:00.000Z",
            new Date(now).toISOString(),
          ),
        )
        .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))
      const seen = new Set<string>()
      return {
        ...label,
        examples: rows
          .filter((row) => {
            const key = JSON.stringify([row.identity_key, row.fingerprint])
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .slice(0, 2)
          .map((row) => ({
            title: String(row.title).slice(0, 200),
            publishedAt: String(row.published_at),
            description: sourceText(String(row.description)).slice(0, 200),
          })),
      }
    })
  }

  // 去重只复用相同账号、当前标签指纹与当前完整正文已对齐的回执。
  sharedReading(entry: SourceEntry) {
    const owner = this.ownerId()
    if (!owner || !this.canPrepare(entry)) return null
    const row = this.db
      .prepare(
        `SELECT p.topic_id,p.reading_evidence FROM content_tag_items i
      JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint)
      WHERE i.owner_id=? AND i.source_key=? AND i.item_id=? AND i.status='ready' AND p.event_state='event'
      AND p.event_material_version=json_extract(i.payload,'$.roundupMaterial.version')
      AND p.event_material_version=?`,
      )
      .get(owner, entry.sourceKey, entry.id, roundupSourceVersion(entry))
    return row?.reading_evidence
      ? {
          topic: String(row.topic_id),
          reading: JSON.parse(String(row.reading_evidence)) as ReadingEvidence,
        }
      : null
  }

  roundupCandidates(jobs: readonly ContentTagJob[], now = Date.now()) {
    const owner = this.ownerId()
    return owner
      ? this.roundupProfiles.candidates(
          owner,
          jobs,
          now,
          CONTENT_TAG_READ_WINDOW_MS,
          (entry) => this.canPrepare(entry) && contentTagEligible(entry, now),
        )
      : []
  }

  private canPrepare(entry: ContentTagEntry) {
    return !this.policy || (this.policy.allowsTagging?.(entry) ?? this.policy.allows("tags", entry))
  }

  // 规则或来源范围变化只分段重评现有轻量库存，GET查询不排队也不触发模型。
  private refreshScope(now: number) {
    if (!this.policy) return
    const version = this.policy.queueVersion?.() ?? this.policy.version()
    if (version !== this.scopeVersion) {
      this.scopeVersion = version
      this.scopeCursor = 0
    }
    if (this.scopeCursor === null) return
    const rows = this.db
      .prepare(
        "SELECT rowid,payload,status FROM content_tag_items WHERE owner_id=? AND rowid>? AND status IN ('missing','pending') ORDER BY rowid LIMIT 64",
      )
      .all(this.ownerId()!, this.scopeCursor)
    for (const row of rows) {
      const entry = JSON.parse(String(row.payload)) as ContentTagEntry
      const next = contentTagEligible(entry, now) && this.canPrepare(entry) ? "pending" : "missing"
      if (row.status !== next)
        this.db
          .prepare(
            "UPDATE content_tag_items SET status=?,updated_at=? WHERE owner_id=? AND rowid=?",
          )
          .run(next, now, this.ownerId()!, row.rowid!)
      this.scopeCursor = Number(row.rowid)
    }
    if (rows.length < 64) this.scopeCursor = null
  }

  claim(now = Date.now()): ContentTagJob[] {
    const owner = this.ownerId()
    if (!owner) return []
    this.refreshScope(now)
    // 崩溃或超时后的请求结果未知，标失败而非自动重发，避免重启后重复付费。
    this.db
      .prepare(
        "UPDATE content_tag_items SET status='failed',attempt=NULL WHERE owner_id=? AND status='running' AND updated_at<?",
      )
      .run(owner, now - 300_000)
    const rows = this.db
      .prepare(
        `SELECT * FROM content_tag_items p WHERE owner_id=? AND status='pending' AND read_state IN (0,1)
          AND NOT EXISTS (SELECT 1 FROM content_tag_items r WHERE r.owner_id=p.owner_id
            AND r.identity_key=p.identity_key AND r.fingerprint=p.fingerprint AND r.status='running')
          ORDER BY read_state,published_at,item_id LIMIT 64`,
      )
      .all(owner)
    return this.claimRows(owner, rows, now, false)
  }

  claimRecovery(now = Date.now()): ContentTagJob[] {
    const owner = this.ownerId()
    if (!owner) return []
    const next = this.db
      .prepare("SELECT next_at FROM content_tag_safe_retry_budget WHERE owner_id=?")
      .get(owner)
    if (next && Number(next.next_at) > now) return []
    this.db.exec("SAVEPOINT content_tag_recovery_claim")
    try {
      const rows = this.db
        .prepare(
          `SELECT i.*,r.retry_at AS safe_retry_at
        FROM content_tag_safe_retries r CROSS JOIN content_tag_items i USING(owner_id,identity_key,fingerprint)
        WHERE r.owner_id=? AND r.retry_at<=? AND i.status='failed' AND i.read_state=0
          AND NOT EXISTS(SELECT 1 FROM content_tag_items k WHERE k.owner_id=r.owner_id
            AND k.identity_key=r.identity_key AND k.fingerprint=r.fingerprint AND k.status='running')
        ORDER BY r.retry_at,i.published_at,i.item_id LIMIT 64`,
        )
        .all(owner, now)
      const jobs = this.claimRows(owner, rows, now, true)
      // 持久化占用窗口，重启也不能连续补领。领取失败则整个事务撤回。
      if (jobs.length)
        this.db
          .prepare("INSERT OR REPLACE INTO content_tag_safe_retry_budget VALUES(?,?)")
          .run(owner, now + SAFE_RETRY_INTERVAL)
      this.db.exec("RELEASE content_tag_recovery_claim")
      return jobs
    } catch (error) {
      this.db.exec("ROLLBACK TO content_tag_recovery_claim; RELEASE content_tag_recovery_claim")
      throw error
    }
  }

  private claimRows(
    owner: string,
    rows: Record<string, SQLOutputValue>[],
    now: number,
    recovery: boolean,
  ): ContentTagJob[] {
    const jobs: ContentTagJob[] = []
    const identities = new Set<string>()
    const skipped: typeof rows = []
    for (const row of rows) {
      const entry = JSON.parse(String(row.payload)) as ContentTagEntry
      if (
        !contentTagEligible(entry, now) ||
        !this.canPrepare(entry) ||
        (recovery && entry.read !== false)
      ) {
        if (recovery) skipped.push(row)
        else
          this.db
            .prepare(
              "UPDATE content_tag_items SET status='missing' WHERE owner_id=? AND source_key=? AND item_id=?",
            )
            .run(owner, entry.sourceKey, entry.id)
        continue
      }
      const completed = this.db
        .prepare(
          "SELECT labels FROM content_tag_completed_labels WHERE owner_id=? AND identity_key=? AND fingerprint=?",
        )
        .get(owner, row.identity_key!, row.fingerprint!)
      if (completed) {
        // 恢复已付费的版本时，同一原文的所有镜像及成员关系一起发布。
        this.db.exec("SAVEPOINT content_tag_replay")
        try {
          const labels = this.resolveLabels(
            owner,
            JSON.parse(String(completed.labels)) as { id: string | null; name: string }[],
          )
          this.writeRelatedLabels(owner, String(row.identity_key), String(row.fingerprint), labels)
          this.db.exec("RELEASE content_tag_replay")
        } catch (error) {
          this.db.exec("ROLLBACK TO content_tag_replay; RELEASE content_tag_replay")
          throw error
        }
        continue
      }
      const key = `${row.identity_key}/${row.fingerprint}`
      if (identities.has(key)) continue
      identities.add(key)
      const attempt = randomUUID()
      this.db
        .prepare(
          "UPDATE content_tag_items SET status='running',attempt=?,updated_at=? WHERE owner_id=? AND source_key=? AND item_id=? AND status=?",
        )
        .run(attempt, now, owner, entry.sourceKey, entry.id, recovery ? "failed" : "pending")
      const retryAt = recovery ? Number(row.safe_retry_at) : undefined
      // 领取时先关闭重试资格：进程若崩溃且请求去向不明，重启不得再次付费。
      if (recovery)
        this.db
          .prepare(
            "UPDATE content_tag_safe_retries SET retry_at=NULL WHERE owner_id=? AND identity_key=? AND fingerprint=?",
          )
          .run(owner, row.identity_key!, row.fingerprint!)
      jobs.push({
        owner,
        attempt,
        fingerprint: String(row.fingerprint),
        identity: String(row.identity_key),
        entry,
        roundupMaterial: (entry as IndexedTagEntry).roundupMaterial,
        queuedAt: Number(row.updated_at),
        claimedAt: now,
        ...(retryAt !== undefined && { retryAt }),
      })
      if (jobs.length >= CONTENT_TAG_BATCH_SIZE) break
    }
    // 暂停或来源出范围不改已有状态，只让这些记录暂时离开队头，给其它来源机会。
    for (const row of skipped)
      this.db
        .prepare(
          "UPDATE content_tag_safe_retries SET retry_at=? WHERE owner_id=? AND identity_key=? AND fingerprint=? AND retry_at=?",
        )
        .run(
          now + SAFE_RETRY_INTERVAL,
          owner,
          row.identity_key!,
          row.fingerprint!,
          row.safe_retry_at!,
        )
    return jobs
  }

  canRunRecovery(job: ContentTagJob, now = Date.now()) {
    if (job.retryAt === undefined) return true
    if (this.ownerId() !== job.owner) return false
    const row = this.row(job.owner, job.entry.sourceKey, job.entry.id)
    if (!row || row.status !== "running" || row.attempt !== job.attempt || row.read_state !== 0)
      return false
    const entry = JSON.parse(String(row.payload)) as ContentTagEntry
    return entry.read === false && contentTagEligible(entry, now) && this.canPrepare(entry)
  }

  // 退避拒绝的是尚未发送的批次，归还领取资格并保留原来排队时间。
  defer(job: ContentTagJob) {
    if (this.ownerId() !== job.owner) return
    const result = this.db
      .prepare(
        "UPDATE content_tag_items SET status=?,attempt=NULL,updated_at=? WHERE owner_id=? AND source_key=? AND item_id=? AND fingerprint=? AND status='running' AND attempt=?",
      )
      .run(
        job.retryAt === undefined ? "pending" : "failed",
        job.queuedAt ?? Date.now(),
        job.owner,
        job.entry.sourceKey,
        job.entry.id,
        job.fingerprint,
        job.attempt,
      )
    if (result.changes && job.retryAt !== undefined)
      this.db
        .prepare(
          "UPDATE content_tag_safe_retries SET retry_at=? WHERE owner_id=? AND identity_key=? AND fingerprint=?",
        )
        .run(job.retryAt, job.owner, job.identity, job.fingerprint)
  }

  private setMembers(owner: string, entry: ContentTagEntry, labels: readonly ContentTag[]) {
    this.db
      .prepare("DELETE FROM content_tag_members WHERE owner_id=? AND source_key=? AND item_id=?")
      .run(owner, entry.sourceKey, entry.id)
    for (const label of labels)
      this.db
        .prepare("INSERT INTO content_tag_members VALUES(?,?,?,?,?,?)")
        .run(
          owner,
          entry.sourceKey,
          entry.id,
          label.id,
          entry.read === null ? null : Number(entry.read),
          entry.publishedAt,
        )
  }

  finish(
    job: ContentTagJob,
    values: readonly { id: string | null; name: string }[] | null,
    roundup?: ContentRoundupClassification,
    // 兼容现行恢复任务的布尔参数和旧候选直接提供的事件分组凭据。
    groupOrRetry?: BoundEvent | boolean,
    retryBeforeStart = false,
    display?: ReadingLabelSelection,
  ) {
    const eventGroup = typeof groupOrRetry === "object" ? groupOrRetry : undefined
    const retryableBeforeStart = typeof groupOrRetry === "boolean" ? groupOrRetry : retryBeforeStart
    const record = (make: () => ArticleRecordWrite) =>
      recordCommittedArticle(this.db, this.articleRecord, job.owner, make)
    const info = () => ({
      refs: [articleRef(job.entry, job.fingerprint)],
      batchId: job.attempt,
      version: String(CONTENT_TAG_VERSION),
    })
    if (job.owner !== this.ownerId()) return
    const current = this.row(job.owner, job.entry.sourceKey, job.entry.id)
    if (
      !current ||
      current.fingerprint !== job.fingerprint ||
      current.identity_key !== job.identity ||
      current.attempt !== job.attempt ||
      current.status !== "running"
    ) {
      record(() => ({
        ...info(),
        stage: "tags",
        status: "skipped",
        reason: "原文版本、处理尝试或任务状态已改变",
      }))
      return
    }
    let eventRecord: (() => ArticleRecordWrite) | undefined
    this.db.exec("SAVEPOINT content_tag_finish")
    try {
      const entry = JSON.parse(String(current.payload)) as IndexedTagEntry
      const eligible = this.canPrepare(entry)
      const labels = this.resolveLabels(job.owner, values ?? [])
      const verifiedDisplay =
        display && labels.length
          ? selectReadingLabels(
              job.owner,
              display,
              [...(roundup?.people ?? []), ...(roundup?.organizations ?? [])],
              () => [
                entry.title,
                sourceText(entry.description ?? ""),
                entry.roundupMaterial?.version === job.roundupMaterial?.version &&
                job.roundupMaterial
                  ? job.roundupMaterial.excerpt
                  : sourceText(entry.content ?? ""),
              ],
            )
          : undefined
      if (verifiedDisplay)
        this.db
          .prepare(
            `INSERT INTO content_tag_display_labels VALUES(?,?,?,?)
            ON CONFLICT(owner_id,identity_key,fingerprint) DO UPDATE SET labels=excluded.labels`,
          )
          .run(job.owner, job.identity, job.fingerprint, JSON.stringify(verifiedDisplay))
      if (roundup && labels.length) {
        // 主题复用已有名称及人工别名；实体显式分型，稳定 ID 只用于原文展示。
        const currentMaterial = (JSON.parse(String(current.payload)) as IndexedTagEntry)
          .roundupMaterial
        const material =
          currentMaterial?.version === job.roundupMaterial?.version
            ? job.roundupMaterial
            : undefined
        const proof =
          !roundup.needsEvidence &&
          groundedRoundupEvent(material, roundup.topic, roundup.event, [
            ...roundup.people,
            ...roundup.organizations,
          ])
        const reading =
          proof && material
            ? readingEvidence(material, proof, roundup.section, roundup.reading)
            : undefined
        // 新回执的贡献无法定位时保持原文独立可见，不能把待核对的材料静默收入旧卡。
        // 仅复用模型在本批依据和历史候选中明确指回的事件。显示标题可同名，不共用身份。
        let topic: ContentTag | undefined
        const linked = Boolean(roundup.event?.sameEvent)
        if (
          proof &&
          reading?.kind !== "unassessed" &&
          material &&
          (!linked ||
            (eventGroup &&
              this.roundupProfiles.accepts(
                job.owner,
                eventGroup,
                roundup.topic!,
                proof,
                (entry) => this.canPrepare(entry) && contentTagEligible(entry, Date.now()),
              )))
        ) {
          const group =
            eventGroup && (linked || eventGroup.name === proof.name)
              ? eventGroup
              : roundupEventSeed(job.owner, job.identity, material.version, proof.name)
          this.db
            .prepare(
              "INSERT INTO content_tag_labels(owner_id,id,name,name_key) VALUES(?,?,?,?) ON CONFLICT(owner_id,id) DO NOTHING",
            )
            .run(job.owner, group.id, group.name, `roundup-event:${group.id}`)
          const canonical = this.db
            .prepare(`${resolvedLabelSql} WHERE l.owner_id=? AND l.id=?`)
            .get(job.owner, group.id)
          if (canonical) topic = { id: String(canonical.id), name: String(canonical.name) }
        }
        const state = topic
          ? "event"
          : material && !roundup.topic && roundup.event === null && roundup.needsEvidence === false
            ? "none"
            : "pending"
        const entities = new Map<string, ContentRoundupEntity>()
        for (const [kind, names] of [
          ["person", roundup.people],
          ["organization", roundup.organizations],
        ] as const) {
          for (const value of names) {
            const name = text(value).slice(0, 60)
            const key = nameKey(name)
            if (key && !entities.has(key))
              entities.set(key, { id: `cte_${hash([job.owner, key]).slice(0, 24)}`, name, kind })
          }
        }
        this.roundupProfiles.save(
          job,
          topic,
          text(roundup.section ?? "").slice(0, 60) || null,
          [...entities.values()],
          state,
          topic && proof ? proof : null,
          topic && linked ? eventGroup?.basis : undefined,
          topic ? reading : undefined,
        )
        eventRecord = () => ({
          ...info(),
          stage: "event",
          status: state === "pending" ? "pending" : state === "none" ? "skipped" : "completed",
          parsed: { state, topic, section: roundup.section, readingKind: reading?.kind },
          action: state === "event" ? "已记录事件身份，等待汇总规则确认成员" : "保留原文",
          reason:
            state === "none"
              ? "原文无具体事件"
              : state === "pending"
                ? !material
                  ? "缺少当前版本的原文材料"
                  : roundup.needsEvidence
                    ? "模型要求补充证据"
                    : !proof
                      ? "事件证据无法在原文定位"
                      : reading?.kind === "unassessed"
                        ? "阅读贡献未能核实"
                        : "同事件引用或成员资格未通过核验"
                : undefined,
        })
      }
      const mirrors: ArticleRecordRef[] = []
      if (eligible) {
        this.writeRelatedLabels(
          job.owner,
          job.identity,
          job.fingerprint,
          labels,
          this.articleRecord
            ? (sibling) => {
                if (sibling.id !== job.entry.id || sibling.sourceKey !== job.entry.sourceKey)
                  mirrors.push(articleRef(sibling, job.fingerprint))
              }
            : undefined,
        )
        if (
          !labels.length &&
          retryableBeforeStart &&
          entry.read === false &&
          current.read_state === 0
        )
          this.scheduleSafeRetry(job)
      } else {
        // 暂停后立刻恢复可能得到同一规则版本，下次领取也要重新检查本次转回库存的项目。
        this.scopeCursor = 0
        // 同一事务缓存已付费结果；范围恢复、原文重新就绪后才展示标签和汇总资料。
        if (labels.length) {
          this.db
            .prepare("INSERT OR REPLACE INTO content_tag_completed_labels VALUES(?,?,?,?)")
            .run(job.owner, job.identity, job.fingerprint, JSON.stringify(labels))
          this.db
            .prepare(
              "DELETE FROM content_tag_safe_retries WHERE owner_id=? AND identity_key=? AND fingerprint=?",
            )
            .run(job.owner, job.identity, job.fingerprint)
        }
        this.db
          .prepare(
            "UPDATE content_tag_items SET status=?,attempt=NULL WHERE owner_id=? AND source_key=? AND item_id=? AND attempt=?",
          )
          // 补领结果不明时仍保持失败，不能因规则恢复把它变回正常待处理。
          .run(
            job.retryAt !== undefined && !labels.length ? "failed" : "missing",
            job.owner,
            job.entry.sourceKey,
            job.entry.id,
            job.attempt,
          )
      }
      this.db.exec("RELEASE content_tag_finish")
      record(() => ({
        ...info(),
        stage: "tags",
        status: eligible ? (labels.length ? "completed" : "failed") : "skipped",
        action: eligible
          ? labels.length
            ? "已应用标签"
            : "未应用标签"
          : "规则范围变化，本次未展示",
        parsed: { labels, displayLabels: verifiedDisplay, recovery: job.retryAt !== undefined },
        reason: !labels.length
          ? retryableBeforeStart
            ? "启动模型前资源不足，按现有策略安排补领"
            : "没有可应用的有效标签"
          : undefined,
      }))
      for (let offset = 0; offset < mirrors.length; offset += 40) {
        const refs = mirrors.slice(offset, offset + 40)
        record(() => ({
          ...info(),
          stage: "tags",
          status: labels.length ? "completed" : "failed",
          refs,
          action: labels.length ? "复用同一原文版本的标签" : "沿用同一原文版本的处理失败状态",
          parsed: { labels, origin: { id: job.entry.id, sourceKey: job.entry.sourceKey } },
        }))
      }
      if (eventRecord) record(eventRecord)
    } catch (error) {
      this.db.exec("ROLLBACK TO content_tag_finish; RELEASE content_tag_finish")
      throw error
    }
  }

  private scheduleSafeRetry(job: ContentTagJob) {
    const current = this.db
      .prepare(
        "SELECT failure_count FROM content_tag_safe_retries WHERE owner_id=? AND identity_key=? AND fingerprint=?",
      )
      .get(job.owner, job.identity, job.fingerprint)
    const failures = Number(current?.failure_count ?? 0) + 1
    const delay = SAFE_RETRY_BACKOFF[failures - 1]
    this.db
      .prepare("INSERT OR REPLACE INTO content_tag_safe_retries VALUES(?,?,?,?,?)")
      .run(job.owner, job.identity, job.fingerprint, failures, delay ? Date.now() + delay : null)
  }

  // 波次审阅结束后在一个事务中发布，任何查询都不会看到只发布一批的中间状态。
  writeWorkerBatch<T>(operation: () => T) {
    return sqliteWriteTransaction(this.db, operation)
  }

  finishWave(
    results: readonly {
      job: ContentTagJob
      labels: readonly { id: string | null; name: string }[] | null
      roundup?: ContentRoundupClassification
      retryableBeforeStart?: boolean
      eventGroup?: BoundEvent
      display?: ReadingLabelSelection
    }[],
  ) {
    if (!results.length) return
    // 任何一篇导致整波回滚时，均不能留下“已应用”的日志。
    sqliteWriteTransaction(this.db, () => {
      for (const { job, labels, roundup, eventGroup, retryableBeforeStart, display } of results)
        this.finish(job, labels, roundup, eventGroup, retryableBeforeStart, display)
    })
  }

  // 人工命名校正只修改指定正文版本的标签，不改共享旧标签的其他文章，也不重新调用模型。
  replaceReviewedLabels(
    ref: Pick<ContentTagEntry, "id" | "sourceKey"> & { expectedFingerprint: string },
    names: readonly string[],
  ): boolean {
    const owner = this.ownerId()
    if (!owner) return false
    const values = z.array(z.string().trim().min(1).max(60)).min(1).max(2).parse(names)
    this.db.exec("SAVEPOINT content_tag_review")
    try {
      const row = this.row(owner, ref.sourceKey, ref.id)
      if (!row || row.fingerprint !== ref.expectedFingerprint || row.status !== "ready") {
        this.db.exec("RELEASE content_tag_review")
        return false
      }
      const labels = this.resolveLabels(
        owner,
        values.map((name) => ({ id: null, name })),
      )
      if (!labels.length) throw new Error("invalid_content_tag_review")
      this.writeRelatedLabels(owner, String(row.identity_key), ref.expectedFingerprint, labels)
      this.db.exec("RELEASE content_tag_review")
      return true
    } catch (error) {
      this.db.exec("ROLLBACK TO content_tag_review; RELEASE content_tag_review")
      throw error
    }
  }

  private resolveLabels(owner: string, values: readonly { id: string | null; name: string }[]) {
    const labels: ContentTag[] = []
    for (const value of values.slice(0, 2)) {
      const name = text(value.name).slice(0, 60)
      if (!name || ["空泛观点", "原始数据", "有据分析", "纯推广", "纯闲聊"].includes(name)) continue
      const key = nameKey(name)
      const existing = value.id
        ? this.db.prepare(`${resolvedLabelSql} WHERE l.owner_id=? AND l.id=?`).get(owner, value.id)
        : undefined
      let same =
        existing ??
        this.db.prepare(`${resolvedLabelSql} WHERE l.owner_id=? AND l.name_key=?`).get(owner, key)
      if (!same) {
        const alternatives = equivalentNameKeys(key)
        if (alternatives.length)
          same = this.db
            .prepare(
              `${resolvedLabelSql} JOIN json_each(?) k ON k.value=l.name_key
                WHERE l.owner_id=? ORDER BY k.key LIMIT 1`,
            )
            .get(JSON.stringify(alternatives), owner)
      }
      const label = same
        ? { id: String(same.id), name: String(same.name) }
        : { id: `ct_${hash([owner, key]).slice(0, 24)}`, name }
      if (!same) {
        this.db
          .prepare("INSERT INTO content_tag_labels VALUES(?,?,?,?)")
          .run(owner, label.id, label.name, key)
        for (const term of contentTagTerms(name))
          this.db
            .prepare("INSERT OR IGNORE INTO content_tag_terms VALUES(?,?,?)")
            .run(owner, term, label.id)
      }
      if (!labels.some((item) => item.id === label.id)) labels.push(label)
    }
    return labels
  }

  private writeRelatedLabels(
    owner: string,
    identity: string,
    fingerprint: string,
    labels: readonly ContentTag[],
    applied?: (entry: ContentTagEntry) => void,
  ) {
    const status = labels.length ? "ready" : "failed"
    // 版本暂时从所有来源消失后再出现，也可按原身份指纹复用人工校正后的最新结果。
    if (labels.length) {
      this.db
        .prepare("INSERT OR REPLACE INTO content_tag_completed_labels VALUES(?,?,?,?)")
        .run(owner, identity, fingerprint, JSON.stringify(labels))
      this.db
        .prepare(
          "DELETE FROM content_tag_safe_retries WHERE owner_id=? AND identity_key=? AND fingerprint=?",
        )
        .run(owner, identity, fingerprint)
    }
    // 相同原文跨Feed/List复用一次判定，但每个来源保留独立读态与身份。
    const siblings = this.db
      .prepare(
        "SELECT * FROM content_tag_items WHERE owner_id=? AND identity_key=? AND fingerprint=?",
      )
      .all(owner, identity, fingerprint)
    for (const sibling of siblings) {
      const entry = JSON.parse(String(sibling.payload)) as ContentTagEntry
      this.db
        .prepare(
          "UPDATE content_tag_items SET status=?,labels=?,attempt=NULL,updated_at=? WHERE owner_id=? AND source_key=? AND item_id=? AND fingerprint=?",
        )
        .run(
          status,
          JSON.stringify(labels),
          Date.now(),
          owner,
          entry.sourceKey,
          entry.id,
          fingerprint,
        )
      this.setMembers(owner, entry, labels)
      applied?.(entry)
    }
  }

  recordRun(
    owner: string,
    count: number,
    status: string,
    result?: { model: string; durationMs: number; usage: unknown },
  ) {
    this.db
      .prepare("INSERT INTO content_tag_runs VALUES(?,?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        owner,
        Date.now(),
        status,
        count,
        result?.model ?? null,
        result?.durationMs ?? null,
        result ? JSON.stringify(result.usage) : null,
      )
  }
}

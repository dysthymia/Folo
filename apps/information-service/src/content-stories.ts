import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"

import { z } from "zod"

import type { ArticleRecordSink } from "./article-record-capture"
import { articleRef, recordArticle } from "./article-record-capture"
import type { ContentAutomationPolicy } from "./content-automation-policy"
import type { ContentDedupeItem, ContentDedupeStore } from "./content-dedupe"
import { contentDedupeEvidence } from "./content-dedupe-evidence"
import type { ContentTagEntry } from "./content-tags"
import { missingMaterialContext } from "./material-context"
import { sourceText } from "./service"
import { sqliteWriteTransaction, waitForWorkerSqliteWrite } from "./sqlite-write"

const VERSION = 2
const WINDOW = 48 * 60 * 60 * 1000
const FRESH_WINDOW = 2 * 60 * 60 * 1000
const OLD_STORIES_PER_FRESH = 3
export const CONTENT_STORY_CONCURRENCY = 5
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export const contentStoryText = (value: string) =>
  value.normalize("NFKC").replaceAll(/\s+/gu, " ").trim()
type Row = Record<string, SQLOutputValue>
type Status = "pending" | "running" | "ready" | "failed"
type Ref = Pick<ContentTagEntry, "id" | "sourceKey">
export type ContentStorySource = Ref & {
  title: string
  url: string | null
  publishedAt: string
}
export type ContentStorySentence = {
  id: string
  text: string
  citations: Array<{ itemId: string; title: string; url: string | null; quote: string }>
}
export type ContentStoryDigest = {
  id: string
  title: string
  status: "ready"
  revision: number
  updatedAt: string
  sentences: ContentStorySentence[]
  sources: ContentStorySource[]
  imagesVerified: false
  // 旧修订无此字段，新修订只用已核对重要信息的原文作为隐藏依据。
  coveredSourceIds?: string[]
}
export type ContentStoryView = Ref & {
  story: {
    id: string
    title: string
    status: Status
    sourceCount: number
    revision: number | null
    updateStatus?: Status | "no_story"
  } | null
}
export type ContentStoryJob = {
  owner: string
  id: string
  labelId: string
  title: string
  attempt: string
  signature: string
  queuedAt?: number
  claimedAt?: number
  queueLane?: "oldest" | "overdue" | "fresh"
  guardGeneration?: number
  excludedIds?: string[]
  instructionVersion?: string
  items: ContentDedupeItem[]
}
export type ContentStorySpan = { id: string; text: string }
export type ContentStoryMaterial = {
  item: ContentDedupeItem
  text: string
  spans: ContentStorySpan[]
  signature: string
}

/** 原文按句分段，超长句按词边界拆分；不删改任何字符，也不让模型重抄证据。 */
export function contentStorySpans(text: string): ContentStorySpan[] {
  const spans: ContentStorySpan[] = []
  const segmenter = new Intl.Segmenter("zh", { granularity: "sentence" })
  for (const { segment } of segmenter.segment(text)) {
    let start = 0
    while (start < segment.length) {
      let end = Math.min(start + 1200, segment.length)
      if (end < segment.length) {
        const space = segment.lastIndexOf(" ", end - 1)
        if (space >= start + 600) end = space + 1
        // UTF-16 边界不能拆开同一个表情或补充平面字符。
        const before = segment.charCodeAt(end - 1)
        const after = segment.charCodeAt(end)
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--
      }
      spans.push({ id: `p${spans.length}`, text: segment.slice(start, end) })
      start = end
    }
  }
  return spans
}
export type ContentStoryPrepared = ContentStoryJob & { materials: ContentStoryMaterial[] }

const storyCitationSchema = z
  .object({
    itemId: z.string(),
    spanId: z
      .string()
      .regex(/^p\d+$/u)
      .max(10),
  })
  .strict()
const storySentenceSchema = z
  .object({
    text: z.string().min(1).max(2000),
    citations: storyCitationSchema.array().min(1).max(12),
  })
  .strict()
export const contentStoryOutputSchema = z
  .object({
    coherent: z.boolean(),
    title: z.string().max(200),
    // 同一事件或同一具体问题必须单独说明；仅共享标签不是合并理由。
    coherence: z.string().max(1200),
    sentences: storySentenceSchema.array().max(18),
  })
  .strict()
export type ContentStoryOutput = z.infer<typeof contentStoryOutputSchema>
const storyFactSchema = z
  .object({
    fact: z.string().trim().min(1).max(350),
    terms: z.string().trim().min(1).max(100).array().min(1).max(5),
    citations: storyCitationSchema.array().min(1).max(4),
  })
  .strict()
export const contentStoryFactOutputSchema = contentStoryOutputSchema.extend({
  facts: storyFactSchema.array().max(18),
  assessments: z
    .object({ itemId: z.string(), coverage: z.enum(["full", "partial", "omitted"]) })
    .strict()
    .array()
    .max(12),
})
export type ContentStoryFactOutput = z.infer<typeof contentStoryFactOutputSchema>
export const contentStorySupplementSchema = z
  .object({ sentences: storySentenceSchema.array().min(1).max(18) })
  .strict()

// 金额和日期可以有全半角及空格差异，数字边界防止把 34.4 错认成 134.4。
function normalizeStoryTerms(value: string) {
  return (
    contentStoryText(value)
      .replaceAll(/\s|(?<=\d),(?=\d{3}\b)/gu, "")
      .replaceAll(/(\d{1,2})月(\d{1,2})日至\1月(\d{1,2})日/gu, "$1月$2日至$3日")
      // “4403万、1580万和1034万美元”在同一并列组内共用末尾的币种。
      .replaceAll(
        /(\d+(?:\.\d+)?[亿万](?:[、和及与]\d+(?:\.\d+)?[亿万])+)(美元|人民币|港元|日元)/gu,
        (_, amounts: string, currency: string) =>
          amounts.replaceAll(/[亿万]/gu, (unit) => unit + currency),
      )
      .replaceAll(
        /第([一二三四五六七八九十]|\d+)个?交易日/gu,
        (_, input: string) =>
          `第${"一二三四五六七八九十".includes(input) ? "一二三四五六七八九十".indexOf(input) + 1 : input}交易日`,
      )
  )
}

function containsStoryTerm(text: string, term: string) {
  const needle = normalizeStoryTerms(term)
  if (!needle) return false
  const literal = needle.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const start = /^\d/u.test(needle) ? "(?<![\\d.])" : ""
  const end = /\d$/u.test(needle) ? "(?![\\d.])" : ""
  return new RegExp(`${start}${literal}${end}`, "u").test(normalizeStoryTerms(text))
}

// 只有引文同时写明报道日期和“昨日”时，才允许换算成前一天；不以抓取时间推断。
function storySourceDate(text: string, year: number) {
  const compact = contentStoryText(text).replaceAll(/\s/gu, "")
  if (!compact.includes("昨日")) return null
  const parts = /消息,?(\d{1,2})月(\d{1,2})日|(\d{1,2})月(\d{1,2})日消息/u.exec(
    compact.slice(0, 90),
  )
  if (!parts || compact.indexOf("昨日") < parts.index + parts[0].length) return null
  const month = Number(parts[1] ?? parts[3])
  const day = Number(parts[2] ?? parts[4])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return null
  date.setUTCDate(day - 1)
  return `${date.getUTCMonth() + 1}月${date.getUTCDate()}日`
}

function storySentenceHasFact(
  sentence: ContentStoryOutput["sentences"][number],
  fact: ContentStoryFactOutput["facts"][number],
) {
  return (
    fact.citations.every(({ itemId, spanId }) =>
      sentence.citations.some((cite) => cite.itemId === itemId && cite.spanId === spanId),
    ) && fact.terms.every((term) => containsStoryTerm(sentence.text, term))
  )
}

type StoryFactAudit = {
  missing: ContentStoryFactOutput["facts"]
  covered: string[]
  sentences: ContentStoryOutput["sentences"]
}

function auditContentStoryFacts(
  draft: ContentStoryFactOutput,
  materials: readonly ContentStoryMaterial[],
): StoryFactAudit | { error: string } {
  if (!draft.coherent)
    return !draft.facts.length && !draft.assessments.length
      ? { missing: [], covered: [], sentences: draft.sentences }
      : { error: "不适合生成综述时仍返回了事实清单或来源评估。" }
  const byId = new Map(materials.map((material) => [material.item.entry.id, material]))
  const excerpts = new Map(
    materials.map(({ item, spans }) => [
      item.entry.id,
      new Map(spans.map(({ id, text }) => [id, text])),
    ]),
  )
  const assessments = new Map(draft.assessments.map(({ itemId, coverage }) => [itemId, coverage]))
  if (
    assessments.size !== draft.assessments.length ||
    [...assessments.keys()].some((id) => !excerpts.has(id))
  )
    return { error: "来源评估含重复或未知的条目 ID。" }
  const factSources = new Set<string>()
  const missing: ContentStoryFactOutput["facts"] = []
  const sentences = draft.sentences.map((sentence) => ({
    ...sentence,
    citations: [...sentence.citations],
  }))
  // 已经串用或编造引文的正文无法靠附加句子修复，避免再发送一次补写请求。
  if (
    sentences.some(({ citations }) =>
      citations.some(({ itemId, spanId }) => !excerpts.get(itemId)?.has(spanId)),
    )
  )
    return { error: "正文引用指向不存在的原文片段。" }
  for (const fact of draft.facts) {
    const evidence = fact.citations.map(({ itemId, spanId }) => excerpts.get(itemId)?.get(spanId))
    if (evidence.some((excerpt) => !excerpt)) return { error: "事实清单引用指向不存在的原文片段。" }
    const dateCitations: typeof fact.citations = []
    for (const term of fact.terms) {
      if (containsStoryTerm(evidence.join(" "), term)) continue
      const dateTerm = contentStoryText(term).replaceAll(/\s/gu, "")
      if (!/^\d{1,2}月\d{1,2}日(?:至(?:\d{1,2}月)?\d{1,2}日)?$/u.test(dateTerm))
        return { error: "事实清单的文字或数值锚点未在指定引文中找到。" }
      if (
        fact.citations.some(
          ({ itemId }, index) =>
            storySourceDate(
              evidence[index]!,
              new Date(byId.get(itemId)!.item.entry.publishedAt).getUTCFullYear(),
            ) === dateTerm,
        )
      )
        continue
      // 文章可能在另一句明确给出区间。只接受同一来源唯一明确的日期段，并把它加入实际引文。
      if (!dateTerm.includes("至")) return { error: "引文未支持事实清单中的日期。" }
      const contexts = [...new Set(fact.citations.map(({ itemId }) => itemId))].flatMap((itemId) =>
        byId
          .get(itemId)!
          .spans.filter(({ text }) => containsStoryTerm(text, term))
          .map(({ id }) => ({ itemId, spanId: id })),
      )
      if (contexts.length !== 1) return { error: "同一来源没有唯一可核对的日期区间。" }
      if (
        !dateCitations.some(
          ({ itemId, spanId }) => itemId === contexts[0]!.itemId && spanId === contexts[0]!.spanId,
        )
      )
        dateCitations.push(contexts[0]!)
    }
    for (const { itemId } of fact.citations) factSources.add(itemId)
    // 同一句须带原出处及金额、区间等锚点，不能用正文其他段落碰巧出现的数字抵消遗漏。
    const sentence = sentences.find((line) => storySentenceHasFact(line, fact))
    if (!sentence) missing.push({ ...fact, citations: [...fact.citations, ...dateCitations] })
    else
      for (const cite of dateCitations) {
        if (
          !sentence.citations.some(
            ({ itemId, spanId }) => itemId === cite.itemId && spanId === cite.spanId,
          )
        )
          sentence.citations.push(cite)
      }
  }
  // 未选用的候选可以省略；事实及正文实际使用的每个来源仍须有明确的覆盖评估。
  if (factSources.size < 2) return { error: "可核对的事实来源不足两篇。" }
  if (
    [...factSources].some((id) => !assessments.has(id)) ||
    sentences.some(({ citations }) => citations.some(({ itemId }) => !factSources.has(itemId))) ||
    [...assessments].some(([id, coverage]) =>
      coverage === "omitted" ? factSources.has(id) : !factSources.has(id),
    )
  )
    return { error: "已用来源、正文引用与覆盖评估不一致。" }
  const covered = [...assessments].filter(([, coverage]) => coverage === "full").map(([id]) => id)
  return { missing, covered, sentences }
}

export function checkContentStoryFacts(
  draft: ContentStoryFactOutput,
  materials: readonly ContentStoryMaterial[],
) {
  const result = auditContentStoryFacts(draft, materials)
  return "error" in result ? null : result
}

/** 综述仅使用完整文字；图片和附件未核验不会阻止保留原文，也不会被模型臆测。 */
export function contentStoryMaterials(items: readonly ContentDedupeItem[]): ContentStoryMaterial[] {
  const result: ContentStoryMaterial[] = []
  const ids = new Set<string>()
  let total = 0
  for (const item of items) {
    if (
      ids.has(item.entry.id) ||
      !contentDedupeEvidence(item).textContentComplete ||
      (item.material && missingMaterialContext(item.material).some((kind) => kind !== "images"))
    )
      continue
    const text = contentStoryText(sourceText(item.material?.content ?? ""))
    // 超限时整篇排除，不能把截断材料当作完整正文。
    if (!text || text.length > 60_000 || total + text.length > 120_000) continue
    ids.add(item.entry.id)
    total += text.length
    result.push({
      item,
      text,
      spans: contentStorySpans(text),
      signature: hash([item.entry.id, text]),
    })
  }
  return result
}

/** 每句话只允许引用本次所属来源的服务端分段，原文与元数据全部由服务器填充。 */
export function validateContentStoryOutput(
  output: unknown,
  materials: readonly ContentStoryMaterial[],
): ContentStoryOutput | null {
  const parsed = contentStoryOutputSchema.safeParse(output)
  if (!parsed.success) return null
  const value = parsed.data
  if (!value.coherent) return value.sentences.length === 0 ? value : null
  if (!value.title.trim() || !value.coherence.trim() || value.sentences.length < 2) return null
  const spans = new Map(
    materials.map((material) => [
      material.item.entry.id,
      new Set(material.spans.map((span) => span.id)),
    ]),
  )
  const used = new Set<string>()
  for (const sentence of value.sentences) {
    for (const citation of sentence.citations) {
      if (!spans.get(citation.itemId)?.has(citation.spanId)) return null
      used.add(citation.itemId)
    }
  }
  // 同标签候选可以相关性不一。只发布至少两篇可验证的来源，不强行引用整批候选。
  return used.size >= 2 ? value : null
}

/** 独立增量综述库：所有候选来自新标签倒排，不读取旧规则输入或旧综述。 */
export class ContentStoryStore {
  private queueSlot = 0

  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly policy?: ContentAutomationPolicy,
    readonly articleRecord?: ArticleRecordSink,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_story_dirty (
        owner_id TEXT NOT NULL,label_id TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(owner_id,label_id)
      );
      CREATE TABLE IF NOT EXISTS content_stories (
        id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,label_id TEXT NOT NULL,title TEXT NOT NULL,
        status TEXT NOT NULL,signature TEXT NOT NULL,selection TEXT NOT NULL,
        source_count INTEGER NOT NULL,revision INTEGER,updated_at INTEGER NOT NULL,attempt TEXT,
        UNIQUE(owner_id,label_id)
      );
      CREATE INDEX IF NOT EXISTS content_story_queue ON content_stories(owner_id,status,updated_at);
      CREATE TABLE IF NOT EXISTS content_story_snapshots (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,signature TEXT NOT NULL,status TEXT NOT NULL,
        PRIMARY KEY(owner_id,story_id,signature)
      );
      CREATE TABLE IF NOT EXISTS content_story_snapshot_details (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,signature TEXT NOT NULL,
        reason_code TEXT NOT NULL,reason TEXT NOT NULL,source_count INTEGER NOT NULL,created_at INTEGER NOT NULL,
        PRIMARY KEY(owner_id,story_id,signature)
      );
      CREATE TABLE IF NOT EXISTS content_story_revisions (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,revision INTEGER NOT NULL,
        material_signatures TEXT NOT NULL,body TEXT NOT NULL,
        PRIMARY KEY(owner_id,story_id,revision)
      );
      CREATE TABLE IF NOT EXISTS content_story_instruction_versions (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,revision INTEGER NOT NULL,instruction_version TEXT NOT NULL,
        PRIMARY KEY(owner_id,story_id,revision)
      );
      CREATE TABLE IF NOT EXISTS content_story_guards (
        owner_id TEXT NOT NULL,label_id TEXT NOT NULL,generation INTEGER NOT NULL,
        PRIMARY KEY(owner_id,label_id)
      );
      CREATE TABLE IF NOT EXISTS content_story_meta (key TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS content_story_member_item ON content_tag_members(owner_id,item_id,label_id);
      CREATE INDEX IF NOT EXISTS content_story_pair_left ON content_dedupe_pairs(owner_id,left_seq,status);
      CREATE INDEX IF NOT EXISTS content_story_pair_right ON content_dedupe_pairs(owner_id,right_seq,status);
      CREATE TRIGGER IF NOT EXISTS content_story_member_insert AFTER INSERT ON content_tag_members BEGIN
        INSERT INTO content_story_dirty VALUES(NEW.owner_id,NEW.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_member_delete AFTER DELETE ON content_tag_members BEGIN
        INSERT INTO content_story_dirty VALUES(OLD.owner_id,OLD.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_member_update AFTER UPDATE ON content_tag_members BEGIN
        INSERT INTO content_story_dirty VALUES(NEW.owner_id,NEW.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_insert AFTER INSERT ON content_tag_members BEGIN
        INSERT INTO content_story_guards VALUES(NEW.owner_id,NEW.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_delete AFTER DELETE ON content_tag_members BEGIN
        INSERT INTO content_story_guards VALUES(OLD.owner_id,OLD.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_member_update AFTER UPDATE ON content_tag_members
      WHEN OLD.published_at<>NEW.published_at OR OLD.label_id<>NEW.label_id
        OR OLD.owner_id<>NEW.owner_id OR OLD.source_key<>NEW.source_key OR OLD.item_id<>NEW.item_id BEGIN
        INSERT INTO content_story_guards VALUES(NEW.owner_id,NEW.label_id,1)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_material AFTER UPDATE ON content_dedupe_items
      WHEN OLD.version<>NEW.version OR OLD.material IS NOT NEW.material OR OLD.restored<>NEW.restored BEGIN
        INSERT INTO content_story_guards SELECT owner_id,label_id,1 FROM content_tag_members
          WHERE owner_id=NEW.owner_id AND source_key=NEW.source_key AND item_id=NEW.item_id
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_pair_update AFTER UPDATE ON content_dedupe_pairs
      WHEN OLD.status<>NEW.status OR OLD.duplicate<>NEW.duplicate BEGIN
        INSERT INTO content_story_guards SELECT DISTINCT m.owner_id,m.label_id,1
          FROM content_dedupe_items i JOIN content_tag_members m
          ON m.owner_id=i.owner_id AND m.source_key=i.source_key AND m.item_id=i.item_id
          WHERE i.owner_id=NEW.owner_id AND i.seq IN (NEW.left_seq,NEW.right_seq)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_guard_pair_insert AFTER INSERT ON content_dedupe_pairs BEGIN
        INSERT INTO content_story_guards SELECT DISTINCT m.owner_id,m.label_id,1
          FROM content_dedupe_items i JOIN content_tag_members m
          ON m.owner_id=i.owner_id AND m.source_key=i.source_key AND m.item_id=i.item_id
          WHERE i.owner_id=NEW.owner_id AND i.seq IN (NEW.left_seq,NEW.right_seq)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_material_update AFTER UPDATE ON content_dedupe_items
      WHEN OLD.version<>NEW.version OR OLD.material IS NOT NEW.material OR OLD.restored<>NEW.restored BEGIN
        INSERT INTO content_story_dirty SELECT owner_id,label_id,1 FROM content_tag_members
          WHERE owner_id=NEW.owner_id AND source_key=NEW.source_key AND item_id=NEW.item_id
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
      CREATE TRIGGER IF NOT EXISTS content_story_pair_update AFTER UPDATE ON content_dedupe_pairs
      WHEN OLD.status<>NEW.status OR OLD.duplicate<>NEW.duplicate BEGIN
        INSERT INTO content_story_dirty SELECT DISTINCT m.owner_id,m.label_id,1
          FROM content_dedupe_items i JOIN content_tag_members m
          ON m.owner_id=i.owner_id AND m.source_key=i.source_key AND m.item_id=i.item_id
          WHERE i.owner_id=NEW.owner_id AND i.seq IN (NEW.left_seq,NEW.right_seq)
        ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1;
      END;
    `)
    // 首次安装只扫新标签索引一次，以后严格消费有界脏队列。
    if (!db.prepare("SELECT 1 FROM content_story_meta WHERE key='seed-v1'").get())
      db.exec(`INSERT OR IGNORE INTO content_story_dirty SELECT DISTINCT owner_id,label_id,1 FROM content_tag_members;
        INSERT OR IGNORE INTO content_story_meta VALUES('seed-v1');`)
  }

  // 规则变动仅唤醒标签索引，原材料签名和成功结果继续用于避免重复付费。
  private refreshPolicy(owner: string) {
    if (!this.policy) return
    const key = `policy:${owner}:${this.policy.version()}`
    if (this.db.prepare("SELECT 1 FROM content_story_meta WHERE key=?").get(key)) return
    this.db.prepare("DELETE FROM content_story_meta WHERE key LIKE ?").run(`policy:${owner}:%`)
    this.db
      .prepare(
        `INSERT INTO content_story_dirty
      SELECT DISTINCT owner_id,label_id,1 FROM content_tag_members WHERE owner_id=?
      ON CONFLICT(owner_id,label_id) DO UPDATE SET generation=generation+1`,
      )
      .run(owner)
    this.db.prepare("INSERT INTO content_story_meta VALUES(?)").run(key)
  }

  // 组内所有材料必须属于同一条规则，不能把多个规则各自允许的来源并在一起。
  private permittedItems(items: ContentDedupeItem[]) {
    if (!this.policy) return items.slice(0, 12)
    let selected: ContentDedupeItem[] = []
    for (const anchor of items) {
      if (!this.policy.allows("stories", anchor.entry)) continue
      const group = [anchor]
      for (const item of items) {
        if (item === anchor || group.length >= 12) continue
        if (
          this.policy.allowsGroup(
            "stories",
            [...group, item].map((value) => value.entry),
          )
        )
          group.push(item)
      }
      if (group.length > selected.length) selected = group
      if (selected.length >= 12) break
    }
    return selected
  }

  // 模型请求发送及完成发布均重新读取当前规则，禁止异步阶段越界。
  permitted(job: ContentStoryJob & { materials?: readonly ContentStoryMaterial[] }) {
    if (this.ownerId() !== job.owner) return false
    if (!this.policy) return true
    const entries = (job.materials?.map((material) => material.item) ?? job.items).map((item) => {
      const row = this.db
        .prepare(
          "SELECT payload FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
        )
        .get(job.owner, item.entry.sourceKey, item.entry.id)
      return row ? (JSON.parse(String(row.payload)) as ContentTagEntry) : null
    })
    return (
      entries.every((entry): entry is ContentTagEntry => entry !== null) &&
      this.policy.allowsGroup("stories", entries) &&
      (job.instructionVersion === undefined ||
        job.instructionVersion === this.instructionVersion(entries))
    )
  }

  /** 首次接入规则Prompt时显式接纳合规旧结果；仅建缓存别名，绝不改写已发表正文。 */
  adoptPublishedInstructionBaseline() {
    const owner = this.ownerId()
    const result = { adopted: 0, skipped: 0, alreadyApplied: false }
    if (!owner || !this.policy?.storyInstructionVersion) return result
    const key = `instruction-baseline:${owner}:v1`
    if (this.db.prepare("SELECT 1 FROM content_story_meta WHERE key=?").get(key))
      return { ...result, alreadyApplied: true }
    const revisions = this.db
      .prepare(
        `SELECT r.* FROM content_story_revisions r
      JOIN content_stories s ON s.owner_id=r.owner_id AND s.id=r.story_id
      WHERE r.owner_id=? ORDER BY r.revision DESC`,
      )
      .all(owner)
    const storyIds = new Set(revisions.map((row) => String(row.story_id)))
    const adopted = new Set<string>()
    const materialQuery = this.db
      .prepare(`SELECT i.*,t.payload AS current_payload FROM content_dedupe_items i
      JOIN content_tag_items t ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
      WHERE i.owner_id=? AND i.source_key=? AND i.item_id=? AND t.status='ready'
      AND t.fingerprint=i.tag_fingerprint AND t.labels=i.labels
      AND json_extract(t.payload,'$.materialVersion') IS json_extract(i.payload,'$.materialVersion')`)
    this.db.exec("SAVEPOINT content_story_instruction_baseline")
    try {
      for (const row of revisions) {
        const id = String(row.story_id)
        if (adopted.has(id)) continue
        // 已在新引擎下生成的修订已有明确指令版本，不能被迁移重新认领。
        if (
          this.db
            .prepare(
              "SELECT 1 FROM content_story_instruction_versions WHERE owner_id=? AND story_id=? AND revision=?",
            )
            .get(owner, id, row.revision!)
        )
          continue
        const digest = JSON.parse(String(row.body)) as ContentStoryDigest
        if (!digest.id.startsWith("cts_") || digest.sources.length < 2) continue
        const items: ContentDedupeItem[] = []
        for (const source of digest.sources) {
          const item = materialQuery.get(owner, source.sourceKey, source.id)
          if (!item) break
          items.push({
            seq: Number(item.seq),
            owner,
            version: String(item.version),
            entry: JSON.parse(String(item.current_payload)) as ContentTagEntry,
            material: item.material
              ? (JSON.parse(String(item.material)) as ContentDedupeItem["material"])
              : null,
            materialStatus: String(item.material_status),
          })
        }
        const materials = contentStoryMaterials(items)
        if (
          materials.length !== digest.sources.length ||
          !this.policy.allowsPublishedGroup(
            "stories",
            items.map((item) => item.entry),
          )
        )
          continue
        const signatures = new Set(JSON.parse(String(row.material_signatures)) as string[])
        // 同一标签或同一条目ID不足以继承旧结果，必须逐篇验证实际发表来源的正文签名。
        if (
          signatures.size !== materials.length ||
          !materials.every((material) => signatures.has(material.signature))
        )
          continue
        const version = this.instructionVersion(items.map((item) => item.entry))
        const signature = this.materialSignature(materials)
        this.db
          .prepare("INSERT INTO content_story_instruction_versions VALUES(?,?,?,?)")
          .run(owner, id, row.revision!, version)
        this.db
          .prepare("INSERT OR IGNORE INTO content_story_snapshots VALUES(?,?,?,'ready')")
          .run(owner, id, signature)
        this.db
          .prepare("INSERT OR IGNORE INTO content_story_snapshot_details VALUES(?,?,?,?,?,?,?)")
          .run(
            owner,
            id,
            signature,
            "adopted_rule_baseline",
            "首次规则切换接纳同材料的合规成功修订，保留原正文和来源，未重新调用模型。",
            materials.length,
            Date.now(),
          )
        adopted.add(id)
      }
      // 一次性标记必须与缓存别名一起落库，之后用户修改Prompt不能再次接纳旧正文。
      this.db.prepare("INSERT INTO content_story_meta VALUES(?)").run(key)
      this.db.exec("RELEASE content_story_instruction_baseline")
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO content_story_instruction_baseline; RELEASE content_story_instruction_baseline",
      )
      throw error
    }
    return { adopted: adopted.size, skipped: storyIds.size - adopted.size, alreadyApplied: false }
  }

  // 自定义要求只补充写作规则，固定的事实连贯性和引用结构仍由服务端约束。
  instructions(job: ContentStoryJob & { materials?: readonly ContentStoryMaterial[] }) {
    return (
      this.policy?.storyInstructions?.(
        (job.materials?.map((material) => material.item) ?? job.items).map((item) => item.entry),
        !!this.row(job.owner, job.id)?.revision,
      ) ?? ""
    )
  }

  private instructionVersion(entries: readonly ContentTagEntry[]) {
    return this.policy?.storyInstructionVersion?.(entries) ?? ""
  }

  private row(owner: string, id: string) {
    return this.db.prepare("SELECT * FROM content_stories WHERE owner_id=? AND id=?").get(owner, id)
  }

  private unsettled(owner: "?" | "s.owner_id", label: "?" | "s.label_id") {
    // 同标签文章的标签、去重队列或正在判断的关系尚未落定时不生成综述。
    return `SELECT 1 FROM content_tag_members m
      JOIN content_tag_items t ON t.owner_id=m.owner_id AND t.source_key=m.source_key AND t.item_id=m.item_id
      LEFT JOIN content_dedupe_queue q ON q.owner_id=m.owner_id AND q.source_key=m.source_key AND q.item_id=m.item_id
      LEFT JOIN content_dedupe_items i ON i.owner_id=m.owner_id AND i.source_key=m.source_key AND i.item_id=m.item_id
      WHERE m.owner_id=${owner} AND m.label_id=${label} AND (t.status IN ('pending','running') OR q.item_id IS NOT NULL
        OR EXISTS(SELECT 1 FROM content_dedupe_pairs p WHERE p.owner_id=m.owner_id AND p.left_seq=i.seq AND p.status IN ('pending','running'))
        OR EXISTS(SELECT 1 FROM content_dedupe_pairs p WHERE p.owner_id=m.owner_id AND p.right_seq=i.seq AND p.status IN ('pending','running')))
      LIMIT 1`
  }

  private settled(owner: string, label: string) {
    return !this.db.prepare(this.unsettled("?", "?")).get(owner, label)
  }

  private candidates(owner: string, label: string, merged: ReadonlySet<string>, now: number) {
    const rows: Row[] = [0, 1].flatMap((read) =>
      this.db
        .prepare(
          `SELECT i.*,t.payload AS current_payload,m.published_at AS published_at FROM content_tag_members m
      JOIN content_tag_items t ON t.owner_id=m.owner_id AND t.source_key=m.source_key AND t.item_id=m.item_id
      JOIN content_dedupe_items i ON i.owner_id=m.owner_id AND i.source_key=m.source_key AND i.item_id=m.item_id
      WHERE m.owner_id=? AND m.label_id=? AND m.read_state=? AND m.published_at>=? AND m.published_at<=?
        AND t.status='ready' AND t.fingerprint=i.tag_fingerprint AND t.labels=i.labels
        AND json_extract(t.payload,'$.materialVersion') IS json_extract(i.payload,'$.materialVersion')
      ORDER BY m.published_at DESC,m.item_id,m.source_key LIMIT 64`,
        )
        .all(
          owner,
          label,
          read,
          read === 0 ? "0000-01-01T00:00:00.000Z" : new Date(now - WINDOW).toISOString(),
          new Date(now).toISOString(),
        ),
    )
    const ids = new Set<string>()
    const items: ContentDedupeItem[] = []
    // 两个资格索引合并后按材料日期排序，读态分区移动不能改变同一候选集合的前十二篇。
    rows.sort(
      (left, right) =>
        String(right.published_at).localeCompare(String(left.published_at)) ||
        String(left.item_id).localeCompare(String(right.item_id)) ||
        String(left.source_key).localeCompare(String(right.source_key)),
    )
    for (const row of rows) {
      const entry = JSON.parse(String(row.current_payload)) as ContentTagEntry
      if (ids.has(entry.id) || merged.has(entry.id)) continue
      ids.add(entry.id)
      items.push({
        seq: Number(row.seq),
        owner,
        version: String(row.version),
        entry,
        material: row.material
          ? (JSON.parse(String(row.material)) as ContentDedupeItem["material"])
          : null,
        materialStatus: String(row.material_status),
      })
    }
    return this.permittedItems(items)
  }

  private publishedSourceCount(owner: string, id: string, revision: SQLOutputValue | undefined) {
    if (!revision) return null
    const row = this.db
      .prepare(
        "SELECT json_array_length(body,'$.sources') AS count FROM content_story_revisions WHERE owner_id=? AND story_id=? AND revision=?",
      )
      .get(owner, id, revision)
    return row ? Number(row.count) : null
  }

  private deferDirty(owner: string, label: string) {
    // 尚未落定的标签移至队尾，不能阻塞后续已就绪标签。
    this.db
      .prepare(
        "UPDATE content_story_dirty SET rowid=(SELECT COALESCE(MAX(rowid),0)+1 FROM content_story_dirty) WHERE owner_id=? AND label_id=?",
      )
      .run(owner, label)
  }

  private selection(items: readonly ContentDedupeItem[]) {
    return items
      .map((item) => [item.entry.id, item.version])
      .sort((a, b) => a[0]!.localeCompare(b[0]!))
  }

  private materialSignature(materials: readonly ContentStoryMaterial[]) {
    const signatures: unknown[] = [VERSION, materials.map((material) => material.signature).sort()]
    const instructions = this.instructionVersion(materials.map((material) => material.item.entry))
    // 使用同时包含创建、更新要求的稳定指纹，防止成功发布后在两种Prompt间循环失效。
    if (instructions) signatures.push(instructions)
    return hash(signatures)
  }

  private recoverExpired(owner: string, now: number) {
    const cutoff = now - 300_000
    // 从执行队列找过期租约。空闲轮询只查索引，也不会打开写事务。
    const expired = this.db
      .prepare(
        "SELECT 1 FROM content_stories WHERE owner_id=? AND status='running' AND updated_at<? LIMIT 1",
      )
      .get(owner, cutoff)
    if (!expired) return
    // 请求结果未知时标记这次快照失败；保留旧的成功修订，等待新材料。
    this.db.exec("SAVEPOINT content_story_recover")
    try {
      this.db
        .prepare(
          `UPDATE content_story_snapshots SET status='failed' WHERE status='running'
          AND (owner_id,story_id,signature) IN (
            SELECT owner_id,id,signature FROM content_stories
            WHERE owner_id=? AND status='running' AND updated_at<?
          )`,
        )
        .run(owner, cutoff)
      this.db
        .prepare(
          `UPDATE content_stories SET status=CASE WHEN revision IS NULL THEN 'failed' ELSE 'ready' END,
          source_count=COALESCE((SELECT json_array_length(r.body,'$.sources') FROM content_story_revisions r
            WHERE r.owner_id=content_stories.owner_id AND r.story_id=content_stories.id AND r.revision=content_stories.revision),source_count),
          attempt=NULL WHERE owner_id=? AND status='running' AND updated_at<?`,
        )
        .run(owner, cutoff)
      this.db.exec("RELEASE content_story_recover")
    } catch (error) {
      this.db.exec("ROLLBACK TO content_story_recover; RELEASE content_story_recover")
      throw error
    }
  }

  plan(
    dedupe: Pick<ContentDedupeStore, "roles">,
    now = Date.now(),
    maxLabels = 8,
    onQueued?: (id: string, signature: string) => void,
  ) {
    const owner = this.ownerId()
    if (!owner) return 0
    this.recoverExpired(owner, now)
    // 停用后仍回收旧租约，保留脏主题供重新启用时处理。
    if (this.policy?.operationEnabled?.("stories") === false) return 0
    this.refreshPolicy(owner)
    const dirty = this.db
      .prepare("SELECT * FROM content_story_dirty WHERE owner_id=? ORDER BY rowid LIMIT ?")
      .all(owner, maxLabels)
    if (!dirty.length) return 0
    const merged = new Set(
      dedupe
        .roles()
        .filter((role) => role.kind === "merged")
        .map((role) => role.itemId),
    )
    let planned = 0
    for (const queued of dirty) {
      const label = String(queued.label_id)
      if (!this.settled(owner, label)) {
        this.deferDirty(owner, label)
        continue
      }
      const items = this.candidates(owner, label, merged, now)
      const id = `cts_${hash([owner, label]).slice(0, 32)}`
      const old = this.row(owner, id)
      if (old?.status === "running") {
        this.deferDirty(owner, label)
        continue
      }
      const selection = JSON.stringify(this.selection(items))
      const signature = this.materialSignature(contentStoryMaterials(items))
      const cached = this.db
        .prepare(
          "SELECT status FROM content_story_snapshots WHERE owner_id=? AND story_id=? AND signature=?",
        )
        .get(owner, id, signature)
      const labelRow = this.db
        .prepare("SELECT name FROM content_tag_labels WHERE owner_id=? AND id=?")
        .get(owner, label)
      // 完整版本相同且没有新文章时，读态、重复视图和重复文章不会产生付费任务。
      if (!old || old.selection !== selection || old.signature !== signature) {
        const pending = items.length >= 2 && !cached
        const status = pending
          ? "pending"
          : old?.revision
            ? "ready"
            : cached?.status === "failed"
              ? "failed"
              : "no_story"
        this.db
          .prepare(
            `INSERT INTO content_stories VALUES(?,?,?,?,?,?,?,?,NULL,?,NULL)
          ON CONFLICT(id) DO UPDATE SET status=excluded.status,signature=excluded.signature,
          selection=excluded.selection,source_count=excluded.source_count,updated_at=excluded.updated_at,attempt=NULL`,
          )
          .run(
            id,
            owner,
            label,
            String(labelRow?.name ?? "综述"),
            status,
            signature,
            selection,
            !pending && old?.revision
              ? (this.publishedSourceCount(owner, id, old.revision) ?? items.length)
              : items.length,
            now,
          )
        if (pending) {
          planned++
          onQueued?.(id, signature)
        }
      }
      this.db
        .prepare("DELETE FROM content_story_dirty WHERE owner_id=? AND label_id=? AND generation=?")
        .run(owner, label, queued.generation!)
    }
    return planned
  }

  claim(
    dedupe: Pick<ContentDedupeStore, "roles">,
    now = Date.now(),
    maxConcurrent = 1,
  ): ContentStoryJob | null {
    const owner = this.ownerId()
    if (!owner || this.policy?.operationEnabled?.("stories") === false) return null
    const limit = Math.max(1, Math.min(CONTENT_STORY_CONCURRENCY, maxConcurrent))
    const running = this.db
      .prepare(
        "SELECT count(*) AS count FROM content_stories WHERE owner_id=? AND status='running'",
      )
      .get(owner)
    if (Number(running?.count) >= limit) return null
    const reserveFresh = this.queueSlot === OLD_STORIES_PER_FRESH
    const reserveOverdue = this.queueSlot === OLD_STORIES_PER_FRESH - 1
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT min(m.published_at) FROM content_tag_members m
          WHERE m.owner_id=s.owner_id AND m.label_id=s.label_id AND m.read_state=0) AS oldest_unread,
          CASE WHEN ? THEN EXISTS (
            SELECT 1 FROM json_each(s.selection) a
            JOIN content_tag_members m ON m.owner_id=s.owner_id AND m.label_id=s.label_id
              AND m.item_id=json_extract(a.value,'$[0]') AND m.read_state=0
            JOIN content_tag_items t ON t.owner_id=m.owner_id AND t.source_key=m.source_key AND t.item_id=m.item_id
            WHERE COALESCE(json_extract(t.payload,'$.insertedAt'),t.published_at) BETWEEN ? AND ?
          ) ELSE 0 END AS fresh_unread,
          CASE WHEN ? AND s.updated_at<=? THEN s.updated_at END AS overdue_at
          FROM content_stories s WHERE s.owner_id=? AND s.status='pending'
          AND NOT EXISTS(${this.unsettled("s.owner_id", "s.label_id")})
          AND NOT EXISTS (SELECT 1 FROM content_story_dirty d WHERE d.owner_id=s.owner_id AND d.label_id=s.label_id)
          ORDER BY fresh_unread DESC,CASE WHEN fresh_unread THEN s.updated_at END,
            overdue_at IS NULL,overdue_at,
            oldest_unread IS NULL,oldest_unread,s.updated_at,s.id LIMIT 8`,
      )
      .all(
        Number(reserveFresh),
        new Date(now - FRESH_WINDOW).toISOString(),
        new Date(now).toISOString(),
        Number(reserveOverdue),
        now - FRESH_WINDOW,
        owner,
      )
    if (!rows.length) return null
    const merged = new Set(
      dedupe
        .roles()
        .filter((role) => role.kind === "merged")
        .map((role) => role.itemId),
    )
    for (const row of rows) {
      const label = String(row.label_id)
      const items = this.candidates(owner, label, merged, now)
      if (items.length < 2 || JSON.stringify(this.selection(items)) !== row.selection) {
        this.db.prepare("INSERT OR IGNORE INTO content_story_dirty VALUES(?,?,1)").run(owner, label)
        continue
      }
      const attempt = randomUUID()
      const claimed = this.db
        .prepare(
          // 同一个主题只有一个待处理记录，原子领取时也校验本轮剩余名额。
          `UPDATE content_stories SET status='running',attempt=?,updated_at=?
          WHERE id=? AND owner_id=? AND status='pending' AND (
            SELECT count(*) FROM content_stories WHERE owner_id=? AND status='running'
          ) < ?`,
        )
        .run(attempt, now, row.id!, owner, owner, limit)
      if (!claimed.changes) continue
      // 每四次各留一次给久等及近期入库的主题。该通道无候选时照常按最早未读走。
      this.queueSlot = (this.queueSlot + 1) % (OLD_STORIES_PER_FRESH + 1)
      return {
        owner,
        id: String(row.id),
        labelId: label,
        title: String(row.title),
        attempt,
        signature: String(row.signature),
        queuedAt: Number(row.updated_at),
        claimedAt: now,
        queueLane: row.fresh_unread ? "fresh" : row.overdue_at ? "overdue" : "oldest",
        items,
      }
    }
    return null
  }

  deferUnsent(job: ContentStoryJob) {
    if (this.ownerId() !== job.owner) return false
    // 尚未发送模型的预检暂停不写失败缓存。继续保留原来的等待起点，待候选刷新后再领取。
    const result = this.db
      .prepare(
        "UPDATE content_stories SET status='pending',attempt=NULL,updated_at=? WHERE owner_id=? AND id=? AND status='running' AND attempt=?",
      )
      .run(job.queuedAt ?? Date.now(), job.owner, job.id, job.attempt)
    if (result.changes)
      this.db
        .prepare("INSERT OR IGNORE INTO content_story_dirty VALUES(?,?,1)")
        .run(job.owner, job.labelId)
    return Boolean(result.changes)
  }

  prepare(
    job: ContentStoryJob,
    dedupe: Pick<ContentDedupeStore, "roles">,
    now = Date.now(),
  ): ContentStoryPrepared | null {
    if (
      this.ownerId() !== job.owner ||
      this.row(job.owner, job.id)?.attempt !== job.attempt ||
      !this.settled(job.owner, job.labelId) ||
      !this.permitted(job)
    )
      return null
    const merged = new Set(
      dedupe
        .roles()
        .filter((role) => role.kind === "merged")
        .map((role) => role.itemId),
    )
    const items = this.candidates(job.owner, job.labelId, merged, now)
    if (JSON.stringify(this.selection(items)) !== JSON.stringify(this.selection(job.items)))
      return null
    const materials = contentStoryMaterials(items)
    const eligibleMaterials =
      !this.policy ||
      this.policy.allowsGroup(
        "stories",
        materials.map((material) => material.item.entry),
      )
    const signature = this.materialSignature(materials)
    const cached = this.db
      .prepare(
        "SELECT status FROM content_story_snapshots WHERE owner_id=? AND story_id=? AND signature=?",
      )
      .get(job.owner, job.id, signature)
    const row = this.row(job.owner, job.id)!
    const revision = row.revision
      ? this.db
          .prepare(
            "SELECT material_signatures FROM content_story_revisions WHERE owner_id=? AND story_id=? AND revision=?",
          )
          .get(job.owner, job.id, row.revision)
      : undefined
    const priorInstructionVersion = row.revision
      ? String(
          this.db
            .prepare(
              "SELECT instruction_version FROM content_story_instruction_versions WHERE owner_id=? AND story_id=? AND revision=?",
            )
            .get(job.owner, job.id, row.revision)?.instruction_version ?? "",
        )
      : ""
    const instructionVersion = this.instructionVersion(
      materials.map((material) => material.item.entry),
    )
    const prior = new Set(
      revision ? (JSON.parse(String(revision.material_signatures)) as string[]) : [],
    )
    // 候选仅缩小时复用原综述；不因已读或过期删除旧证据，也不重复付费改写。
    if (
      materials.length < 2 ||
      !eligibleMaterials ||
      cached ||
      (prior.size > 0 &&
        priorInstructionVersion === instructionVersion &&
        materials.every((material) => prior.has(material.signature)) &&
        (!this.policy || prior.size === materials.length))
    ) {
      const status = row.revision ? "ready" : cached?.status === "failed" ? "failed" : "no_story"
      this.db
        .prepare(
          "UPDATE content_stories SET status=?,signature=?,source_count=?,attempt=NULL WHERE id=? AND attempt=?",
        )
        .run(
          status,
          signature,
          row.revision
            ? (this.publishedSourceCount(job.owner, job.id, row.revision) ?? materials.length)
            : materials.length,
          job.id,
          job.attempt,
        )
      this.db
        .prepare("INSERT OR IGNORE INTO content_story_snapshots VALUES(?,?,?,?)")
        .run(job.owner, job.id, signature, status)
      // 零模型准备结果也保存原因；缓存命中不覆盖原有模型解释。
      this.recordSnapshotDetail(
        job,
        signature,
        materials.length < 2
          ? "insufficient_materials"
          : !eligibleMaterials
            ? "materials_out_of_scope"
            : cached
              ? "cached_result"
              : "reuse_revision",
        materials.length < 2
          ? "可用完整文字来源少于两篇。"
          : !eligibleMaterials
            ? "完整文字来源未满足当前综述范围。"
            : cached
              ? "复用已有快照；旧快照未保存具体原因。"
              : "来源仅缩减，复用已发布修订。",
        materials.length,
        now,
        false,
      )
      recordArticle(this.articleRecord, job.owner, () => ({
        stage: "story",
        batchId: job.attempt,
        rule: job.labelId,
        version: instructionVersion,
        status: status === "failed" ? "failed" : "skipped",
        action: "本次无需生成综述",
        refs: items.map(({ entry, version }) => articleRef(entry, version)),
        parsed: { storyId: job.id, signature },
        reason:
          materials.length < 2
            ? "可用完整来源不足两篇"
            : !eligibleMaterials
              ? "完整来源不满足规则"
              : cached
                ? "复用已有快照"
                : "来源仅缩减，复用已发布修订",
      }))
      return null
    }
    this.db
      .prepare("UPDATE content_stories SET signature=?,source_count=? WHERE id=? AND attempt=?")
      .run(signature, materials.length, job.id, job.attempt)
    const guard = this.db
      .prepare("SELECT generation FROM content_story_guards WHERE owner_id=? AND label_id=?")
      .get(job.owner, job.labelId)
    return {
      ...job,
      signature,
      items,
      materials,
      instructionVersion,
      guardGeneration: Number(guard?.generation ?? 0),
      excludedIds: [...merged],
    }
  }

  beginWrite(job: ContentStoryPrepared) {
    const row = this.row(job.owner, job.id)
    const guard = this.db
      .prepare("SELECT generation FROM content_story_guards WHERE owner_id=? AND label_id=?")
      .get(job.owner, job.labelId)
    if (
      row?.status !== "running" ||
      row.attempt !== job.attempt ||
      row.signature !== job.signature ||
      job.guardGeneration !== Number(guard?.generation ?? 0) ||
      !this.permitted(job) ||
      !this.settled(job.owner, job.labelId)
    )
      return false
    // 确认将提交模型时才保留在途签名，避免把预检暂停当成一次未知付费结果。
    return Boolean(
      this.db
        .prepare("INSERT OR IGNORE INTO content_story_snapshots VALUES(?,?,?,'running')")
        .run(job.owner, job.id, job.signature).changes,
    )
  }

  // 回执与状态指针在同一个事务内，等锁时保留当前模型结果。
  waitForWrite<T>(write: () => T) {
    return waitForWorkerSqliteWrite(this.db, write)
  }

  finish(job: ContentStoryJob, output: unknown, now = Date.now()) {
    return sqliteWriteTransaction(this.db, () => this.finishLocked(job, output, now))
  }

  private finishLocked(job: ContentStoryJob, output: unknown, now: number) {
    if (this.ownerId() !== job.owner) return false
    const row = this.row(job.owner, job.id)
    if (
      !row ||
      row.status !== "running" ||
      row.attempt !== job.attempt ||
      row.signature !== job.signature
    )
      return false
    const materials = contentStoryMaterials(job.items)
    // 回复落库前再次校验版本与全文摘要；迟到回复不能覆盖新正文或新归属。
    const current = job.items.map((item) =>
      this.db
        .prepare(
          "SELECT i.version,i.material,t.fingerprint,i.tag_fingerprint,t.labels,i.labels AS dedupe_labels,t.payload,i.payload AS dedupe_payload FROM content_dedupe_items i JOIN content_tag_items t ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id WHERE i.owner_id=? AND i.seq=?",
        )
        .get(job.owner, item.seq),
    )
    const guard = this.db
      .prepare("SELECT generation FROM content_story_guards WHERE owner_id=? AND label_id=?")
      .get(job.owner, job.labelId)
    // 仍合格的读态切换只产生后续维护任务，不能丢弃已经付费的正文结果。
    // 独立守卫保留真实成员、材料和去重关系变更，资格变化则核对当前有界候选。
    const sameSelection =
      JSON.stringify(
        this.selection(
          this.candidates(job.owner, job.labelId, new Set(job.excludedIds ?? []), now),
        ),
      ) === JSON.stringify(this.selection(job.items))
    const valid =
      this.permitted(job) &&
      (job.instructionVersion ?? "") ===
        this.instructionVersion(materials.map((material) => material.item.entry)) &&
      (job.guardGeneration === undefined ||
        job.guardGeneration === Number(guard?.generation ?? 0)) &&
      sameSelection &&
      current.every(
        (item, index) =>
          item &&
          item.version === job.items[index]!.version &&
          item.fingerprint === item.tag_fingerprint &&
          item.labels === item.dedupe_labels &&
          (JSON.parse(String(item.payload)) as ContentTagEntry).materialVersion ===
            (JSON.parse(String(item.dedupe_payload)) as ContentTagEntry).materialVersion &&
          item.material ===
            (job.items[index]!.material ? JSON.stringify(job.items[index]!.material) : null),
      )
    const checkedDraft = contentStoryFactOutputSchema.safeParse(output)
    const draft = checkedDraft.success ? checkedDraft.data : null
    const inspected = draft ? auditContentStoryFacts(draft, materials) : null
    const factError = inspected && "error" in inspected ? inspected.error : null
    const audit = inspected && "missing" in inspected ? inspected : null
    const candidate = draft
      ? {
          coherent: draft.coherent,
          title: draft.title,
          coherence: draft.coherence,
          sentences: audit?.sentences ?? draft.sentences,
        }
      : output
    let parsed =
      valid && (!draft || (audit && !audit.missing.length))
        ? validateContentStoryOutput(candidate, materials)
        : null
    const citedIds = new Set(
      parsed?.sentences.flatMap((sentence) => sentence.citations.map(({ itemId }) => itemId)),
    )
    const citedMaterials = materials.filter(({ item }) => citedIds.has(item.entry.id))
    // 模型选择的来源子集也必须独立匹配原规则，尤其不能省略唯一能触发规则的文章。
    const scopeChanged =
      !!parsed?.coherent &&
      citedMaterials.length !== materials.length &&
      !this.permitted({ ...job, materials: citedMaterials })
    if (scopeChanged) parsed = null
    // 保留可追溯的拒绝原因；不额外调用模型，也不因增加诊断而使历史缓存失效。
    this.recordSnapshotDetail(
      job,
      job.signature,
      !valid
        ? "stale_materials"
        : !parsed
          ? "invalid_output"
          : parsed.coherent
            ? "published"
            : "model_no_story",
      !valid
        ? "执行期间来源、正文或去重归属发生变化，拒绝迟到结果。"
        : !parsed
          ? scopeChanged
            ? "实际引用的来源子集不满足综述规则或未使用对应的规则指令。"
            : factError
              ? factError
              : draft && audit?.missing.length
                ? "正文仍缺少证据清单中的关键事实或对应出处。"
                : "模型未返回可验证的综述或来源引用。"
          : parsed.coherence,
      materials.length,
      now,
      true,
    )
    let status = parsed?.coherent ? "ready" : parsed ? "no_story" : "failed"
    const revision = Number(row.revision ?? 0) + (status === "ready" ? 1 : 0)
    if (status === "ready" && parsed) {
      const byId = new Map(citedMaterials.map((material) => [material.item.entry.id, material]))
      const body: ContentStoryDigest = {
        id: job.id,
        title: parsed.title,
        status: "ready",
        revision,
        updatedAt: new Date(now).toISOString(),
        imagesVerified: false,
        ...(audit ? { coveredSourceIds: audit.covered } : {}),
        sources: citedMaterials.map(({ item: { entry } }) => ({
          id: entry.id,
          sourceKey: entry.sourceKey,
          title: entry.title,
          url: entry.url,
          publishedAt: entry.publishedAt,
        })),
        sentences: parsed.sentences.map((sentence, index) => ({
          id: `${revision}-${index + 1}`,
          text: sentence.text,
          citations: sentence.citations.map((citation) => ({
            itemId: citation.itemId,
            title: byId.get(citation.itemId)!.item.entry.title,
            url: byId.get(citation.itemId)!.item.entry.url,
            quote: byId.get(citation.itemId)!.spans.find((span) => span.id === citation.spanId)!
              .text,
          })),
        })),
      }
      this.db
        .prepare("INSERT INTO content_story_revisions VALUES(?,?,?,?,?)")
        .run(
          job.owner,
          job.id,
          revision,
          JSON.stringify(citedMaterials.map((material) => material.signature)),
          JSON.stringify(body),
        )
      this.db
        .prepare("INSERT INTO content_story_instruction_versions VALUES(?,?,?,?)")
        .run(job.owner, job.id, revision, job.instructionVersion ?? "")
      this.db
        .prepare("UPDATE content_stories SET title=?,revision=? WHERE id=?")
        .run(body.title, revision, job.id)
    }
    // 新快照失败仍保留已发布修订，面板可继续读取旧版本。
    if (status !== "ready" && row.revision) status = "ready"
    this.db
      .prepare(
        "UPDATE content_stories SET status=?,updated_at=?,source_count=?,attempt=NULL WHERE id=? AND attempt=?",
      )
      .run(
        status,
        now,
        status === "ready"
          ? (this.publishedSourceCount(job.owner, job.id, revision) ?? materials.length)
          : materials.length,
        job.id,
        job.attempt,
      )
    this.db
      .prepare(
        "INSERT INTO content_story_snapshots VALUES(?,?,?,?) ON CONFLICT(owner_id,story_id,signature) DO UPDATE SET status=excluded.status",
      )
      .run(
        job.owner,
        job.id,
        job.signature,
        parsed ? (parsed.coherent ? "ready" : "no_story") : "failed",
      )
    return valid && Boolean(parsed)
  }

  private recordSnapshotDetail(
    job: ContentStoryJob,
    signature: string,
    code: string,
    reason: string,
    sourceCount: number,
    now: number,
    replace: boolean,
  ) {
    const conflict = replace
      ? "DO UPDATE SET reason_code=excluded.reason_code,reason=excluded.reason,source_count=excluded.source_count,created_at=excluded.created_at"
      : "DO NOTHING"
    this.db
      .prepare(
        `INSERT INTO content_story_snapshot_details VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,story_id,signature) ${conflict}`,
      )
      .run(job.owner, job.id, signature, code, reason.slice(0, 1200), sourceCount, now)
  }

  query(refs: readonly Ref[]): ContentStoryView[] {
    const owner = this.ownerId()
    return refs.map(({ id, sourceKey }) => {
      const row = owner
        ? this.db
            .prepare(
              `SELECT s.* FROM content_tag_members m JOIN content_stories s
        ON s.owner_id=m.owner_id AND s.label_id=m.label_id WHERE m.owner_id=? AND m.source_key=? AND m.item_id=?
        AND s.status IN ('pending','running','ready','failed') AND s.source_count>=2
        ORDER BY (s.revision IS NOT NULL) DESC,s.updated_at DESC LIMIT 1`,
            )
            .get(owner, sourceKey, id)
        : undefined
      return {
        id,
        sourceKey,
        story: row
          ? {
              id: String(row.id),
              title: String(row.title),
              status: String(row.status) as Status,
              sourceCount: Number(row.source_count),
              revision: row.revision ? Number(row.revision) : null,
              updateStatus: String(
                this.db
                  .prepare(
                    "SELECT status FROM content_story_snapshots WHERE owner_id=? AND story_id=? AND signature=?",
                  )
                  .get(owner!, row.id!, row.signature!)?.status ?? row.status,
              ) as Status | "no_story",
            }
          : null,
      }
    })
  }

  digest(id: string): ContentStoryDigest | null {
    const owner = this.ownerId()
    if (!owner || !/^cts_[a-f0-9]{32}$/u.test(id)) return null
    const row = this.db
      .prepare(
        `SELECT r.body FROM content_stories s JOIN content_story_revisions r
      ON r.owner_id=s.owner_id AND r.story_id=s.id AND r.revision=s.revision WHERE s.owner_id=? AND s.id=?`,
      )
      .get(owner, id)
    return row ? (JSON.parse(String(row.body)) as ContentStoryDigest) : null
  }
}

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmodSync, mkdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

import type { ConditionSet, RuleSet } from "@follow/information-core"
import { dirname } from "pathe"

import type { AIProvider } from "./ai-config"
import type { ReasoningEffort } from "./ai-reasoning"
import type { ProcessingInput } from "./automation-store"
import { AutomationStore } from "./automation-store"
import { RuleContentAutomationPolicy } from "./content-automation-policy"
import { ContentDedupeStore } from "./content-dedupe"
import { ContentStoryStore } from "./content-stories"
import { ContentStoryPublicationStore } from "./content-story-publications"
import { ContentTagStore } from "./content-tags"
import { ExportStore } from "./export-store"
import type { Source, SourceEntry } from "./folo"
import { HiddenReadOutbox } from "./hidden-read-sync"
import { ProcessingDedupeStore } from "./processing-dedupe"
import { normalizeEventMentions } from "./processing-event-mentions"
import type { EventRecallMetadata } from "./processing-event-recall"
import { ProcessingEventRegistry } from "./processing-event-registry"
import { ProcessingFeedbackStore } from "./processing-feedback"
import { ProcessingReadingStore } from "./processing-reading-store"
import { resolveAIRuleSourceKeys } from "./processing-rule-scope"
import { ProcessingScheduleStore } from "./processing-schedule"
import { ProcessingSemanticStore } from "./processing-semantic-store"
import { SourceSyncStore } from "./processing-source-sync"
import { ProcessingStateStore } from "./processing-state"
import { ResearchStore } from "./research-store"
import { StoryStore } from "./story-store"
import { SubscriptionTagStore } from "./subscription-tags"
import { XQueryStore } from "./x-query-store"

export type Summary = { summary: string; points: string[]; entryId: string }
export type Job = {
  id: string
  kind: "scan" | "process"
  status: "queued" | "running" | "succeeded" | "failed"
  sourceKey: string
  itemId: string | null
  model: string | null
  provider?: AIProvider
  baseUrl?: string
  // 队列创建时固定强度，后续设置变化不能替换旧任务的推理预算。
  reasoningEffort?: ReasoningEffort
  error: string | null
  createdAt: string
  updatedAt: string
  cursor: string | null
  pages: number
  limit: number
  pageBudget: number
  coverage: "pending" | "budget" | "end" | "timestamp_boundary"
}
export type Result = {
  id: string
  itemId: string
  sourceKey: string
  title: string
  model: string
  material: "source_text" | "description_only"
  createdAt: string
  payload: Summary
  durationMs: number
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null
}

function categoryReferences(conditionSet: ConditionSet): Array<{ view: number; name: string }> {
  if ("all" in conditionSet) return []
  return conditionSet.anyOf.flatMap((group) =>
    group.allOf.flatMap((condition) =>
      condition.field === "category_ref" ? [condition.value] : [],
    ),
  )
}

function ruleSetCategoryReferences(config: RuleSet) {
  return config.rules.flatMap((rule) => [
    ...categoryReferences(rule.when),
    ...rule.actions.flatMap((action) =>
      action.type === "ai_aggregate" || action.type === "ai_dedupe"
        ? categoryReferences(action.scope)
        : [],
    ),
  ])
}

// 数据库只保存白名单业务字段；Folo 凭据由独立受限文件按次读取，不放进业务快照。
export class Store {
  private readonly db: DatabaseSync
  readonly automation: AutomationStore
  readonly subscriptionTags: SubscriptionTagStore
  readonly processingState: ProcessingStateStore
  readonly semantics: ProcessingSemanticStore
  readonly contentAutomation: RuleContentAutomationPolicy
  readonly contentTags: ContentTagStore
  readonly hiddenRead: HiddenReadOutbox
  readonly contentDedupe: ContentDedupeStore
  readonly contentStories: ContentStoryStore
  readonly contentStoryPublications: ContentStoryPublicationStore
  readonly events: ProcessingEventRegistry
  readonly feedback: ProcessingFeedbackStore
  readonly exports: ExportStore
  readonly research: ResearchStore
  readonly reading: ProcessingReadingStore
  readonly dedupe: ProcessingDedupeStore
  readonly schedule: ProcessingScheduleStore
  readonly sourceSync: SourceSyncStore
  readonly stories: StoryStore
  readonly xQueries: XQueryStore

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path, { timeout: 5_000 })
    if (path !== ":memory:") chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (key TEXT PRIMARY KEY, body TEXT NOT NULL, active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (source_key TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(source_key,id));
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS results (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL);
    `)
    this.automation = new AutomationStore(
      this.db,
      () => this.ownerId,
      (config) => this.categoryReferencesValid(config),
    )
    this.subscriptionTags = new SubscriptionTagStore(this.db, () => this.ownerId)
    // 三个新操作共用已发布规则的条件与总开关，标签只作为候选索引。
    this.contentAutomation = new RuleContentAutomationPolicy(
      this.db,
      () => this.ownerId,
      () => this,
    )
    this.contentTags = new ContentTagStore(this.db, () => this.ownerId, this.contentAutomation)
    // 去重拥有自己的关系与人工恢复记录，只定点查询来源名称。
    this.contentDedupe = new ContentDedupeStore(
      this.db,
      () => this.ownerId,
      (key) => {
        const row = this.db
          .prepare("SELECT json_extract(body,'$.title') AS title FROM sources WHERE key=?")
          .get(key)
        return row?.title ? String(row.title) : key
      },
      this.contentAutomation,
    )
    // 新综述只监听新标签与独立去重的变化，保留旧Story历史和暂停状态。
    this.contentStories = new ContentStoryStore(this.db, () => this.ownerId, this.contentAutomation)
    // 成功综述独立发布为私人文章，读态和原文恢复不回写官方条目。
    this.contentStoryPublications = new ContentStoryPublicationStore(
      this.db,
      () => this.ownerId,
      this.contentAutomation,
    )
    // 同一账号的队列、原文版本与派生 Story 共用事务数据库。
    this.processingState = new ProcessingStateStore(this.db, this.automation)
    this.events = new ProcessingEventRegistry(this.db, this.automation, () => this.ownerId)
    this.semantics = new ProcessingSemanticStore(
      this.db,
      this.automation,
      () => this.ownerId,
      (input, decision, id) => this.events.publish(input, decision, id),
    )
    this.feedback = new ProcessingFeedbackStore(this.db, () => this.ownerId)
    this.exports = new ExportStore(this.db, () => this.ownerId)
    this.research = new ResearchStore(this.db, () => this.ownerId)
    this.schedule = new ProcessingScheduleStore(
      this.db,
      () => this.ownerId,
      (scope) => {
        // 动态范围只在创建批次前展开；fixed 仍使用用户明确保存的名单。
        if (scope.mode === "rules") return resolveAIRuleSourceKeys(this)
        return this.sources()
          .filter(
            (source) =>
              !source.hideFromTimeline &&
              source.origin !== "generated" &&
              !source.key.startsWith("generated:"),
          )
          .filter(
            (source) =>
              scope.mode !== "category" ||
              (source.view === scope.view && source.category === scope.category),
          )
          .map((source) => source.key)
      },
    )
    this.sourceSync = new SourceSyncStore(
      this.db,
      () => (this.ownerId ? this.xQueries.sources() : []),
      () => this.ownerId,
    )
    this.stories = new StoryStore(this.db, (members) => {
      // 完全未登记的旧 Story 维持兼容；已有归属时人工移出/拆分不能被重新拼回。
      const registered = members.some((member) => {
        const input = this.automation.inputs([member.inputSeq])[0]
        return input && this.events.entryEvents(input).length > 0
      })
      return !registered || this.events.confirmedEventIdsForMembers(members).length > 0
    })
    this.xQueries = new XQueryStore(this.db, () => this.ownerId)
    this.dedupe = new ProcessingDedupeStore(this.db, () => this.automation.inputs())
    this.reading = new ProcessingReadingStore(
      this.db,
      () => this.ownerId,
      this.automation,
      this.processingState,
      this.stories,
      this.dedupe,
      () => this.schedule.snapshot().config,
      // 已读参考无需单篇决定，但投影仍须核对当前分类、标签与显式规则。
      {
        sourceSync: this.sourceSync,
        subscriptionTags: this.subscriptionTags,
        sources: () => this.sources(),
      },
      this.contentStoryPublications,
    )
    // 首次增加版本层时迁入已有材料；新增表失败会保留旧库，不重建或清空数据。
    if (
      !this.db.prepare("SELECT 1 FROM metadata WHERE key='processing_inputs_initialized'").get()
    ) {
      this.transaction(() => {
        for (const row of this.db.prepare("SELECT body FROM entries ORDER BY rowid").all())
          this.automation.capture(JSON.parse(String(row.body)) as SourceEntry)
        this.db.prepare("INSERT INTO metadata VALUES('processing_inputs_initialized','1')").run()
      })
    }
    this.hiddenRead = new HiddenReadOutbox(this.db)
  }

  // 只登记已保存的当前决定；不会补抓来源、扩展计划范围或请求模型。
  synchronizeEvents(inputSeqs?: readonly number[]) {
    if (!this.ownerId) return
    for (const { input, decision, decisionId } of this.processingState.published(inputSeqs))
      this.events.publish(input, decision, decisionId)
    // 单篇结果读取只补登记目标事件；Story 关系由完整后台同步维护，避免读取时遍历所有综述。
    if (inputSeqs) return
    this.stories.synchronizeEventLinks((revision) =>
      this.events.confirmedEventIdsForMembers(revision.members),
    )
  }

  // 召回只读取当前发布指针和确认归属；展示标题、候选事件与人工移出不能成为合并依据。
  eventRecall(input: ProcessingInput): EventRecallMetadata {
    const empty = { eventIds: [], identities: [] }
    if (!this.ownerId) return empty
    const published = this.processingState.published([input.seq])[0]
    if (
      !published?.input.current ||
      published.input.contentVersion !== input.contentVersion ||
      published.input.generation !== input.generation ||
      published.input.releaseVersion !== input.releaseVersion
    )
      return empty
    const memberships = this.events
      .entryEvents(published.input)
      .filter(
        ({ event, membership }) =>
          event.status === "confirmed" &&
          membership.state === "confirmed" &&
          membership.decisionId === published.decisionId,
      )
    return {
      eventIds: [...new Set(memberships.map(({ event }) => event.id))],
      // 保留该篇原文实际核验的身份，人工移动不能把另一事件的身份反写成当前原文证据。
      identities: normalizeEventMentions(published.decision.semantic ?? {}).map(
        (mention) => mention.identity,
      ),
    }
  }

  transaction(operation: () => void) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      operation()
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  get ownerId(): string | null {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key='owner'").get()
    return typeof row?.value === "string" ? row.value : null
  }

  bindOwner(ownerId: string) {
    this.transaction(() => {
      if (this.ownerId && this.ownerId !== ownerId) throw new Error("account_changed")
      this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('owner', ?)").run(ownerId)
    })
  }

  replaceSources(sources: Source[], syncedAt?: string) {
    this.transaction(() => {
      this.db.exec("UPDATE sources SET active=0")
      const insert = this.db.prepare("INSERT OR REPLACE INTO sources VALUES (?, ?, 1)")
      for (const source of sources) insert.run(source.key, JSON.stringify(source))
      this.db
        .prepare("INSERT OR REPLACE INTO metadata VALUES ('source_inventory_known', '1')")
        .run()
      // 增量同步传入时间时，来源条件快照与主来源表必须同一事务提交。
      if (syncedAt) this.sourceSync.replaceSources(sources, syncedAt)
    })
  }

  sources(): Source[] {
    const foloSources = this.db
      .prepare("SELECT body FROM sources WHERE active=1 ORDER BY key")
      .all()
      .map((row) => JSON.parse(String(row.body)) as Source)
    // 搜索来源来自保存查询，主站订阅同步不会误删这组私人绑定。
    return [...foloSources, ...(this.ownerId ? this.xQueries.sources() : [])]
  }

  sourceInventoryKnown(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM metadata WHERE key='source_inventory_known'").get(),
    )
  }

  private categoryReferencesValid(config: RuleSet): boolean {
    if (!this.sourceInventoryKnown()) return true
    const categories = new Set(
      this.sources().flatMap((source) =>
        source.category === null ? [] : [`${source.view}\u0000${source.category}`],
      ),
    )
    return ruleSetCategoryReferences(config).every(({ view, name }) =>
      categories.has(`${view}\u0000${name}`),
    )
  }

  entry(sourceKey: string, id: string): SourceEntry | null {
    const row = this.db
      .prepare("SELECT body FROM entries WHERE source_key=? AND id=?")
      .get(sourceKey, id)
    return row ? (JSON.parse(String(row.body)) as SourceEntry) : null
  }

  saveEntry(entry: SourceEntry) {
    // 综述属于派生产物，不能递归 capture 成新的原始材料。
    const sourceRow = this.db
      .prepare("SELECT body FROM sources WHERE key=? AND active=1")
      .get(entry.sourceKey)
    if (
      entry.sourceKey.startsWith("generated:") ||
      (sourceRow && (JSON.parse(String(sourceRow.body)) as Source).origin === "generated")
    )
      throw new Error("generated_source_capture_forbidden")
    this.db.exec("SAVEPOINT save_entry")
    try {
      this.db
        .prepare("INSERT OR REPLACE INTO entries VALUES (?, ?, ?)")
        .run(entry.sourceKey, entry.id, JSON.stringify(entry))
      this.automation.capture(entry)
      this.db.exec("RELEASE save_entry")
    } catch (error) {
      this.db.exec("ROLLBACK TO save_entry; RELEASE save_entry")
      throw error
    }
  }

  saveListedEntry(entry: SourceEntry) {
    const previous = this.entry(entry.sourceKey, entry.id)
    const missingBody = Boolean(previous?.content && !entry.content)
    // 缺正文的列表只含预览媒体（数量也可能更少），必须与已保存正文保留同一份详情元数据。
    this.saveEntry(
      previous
        ? {
            ...entry,
            content: entry.content || previous.content,
            imageCount: missingBody
              ? previous.imageCount
              : (entry.imageCount ?? previous.imageCount),
            mediaLength: missingBody
              ? previous.mediaLength
              : (entry.mediaLength ?? previous.mediaLength),
            attachmentsDuration: missingBody
              ? previous.attachmentsDuration
              : (entry.attachmentsDuration ?? previous.attachmentsDuration),
          }
        : entry,
    )
  }

  saveJob(job: Job) {
    job.updatedAt = new Date().toISOString()
    this.db
      .prepare("INSERT OR REPLACE INTO jobs VALUES (?, ?, ?)")
      .run(job.id, JSON.stringify(job), job.status)
  }

  job(id: string): Job | null {
    const row = this.db.prepare("SELECT body FROM jobs WHERE id=?").get(id)
    return row ? (JSON.parse(String(row.body)) as Job) : null
  }

  jobs(): Job[] {
    return this.db
      .prepare("SELECT body FROM jobs ORDER BY rowid DESC LIMIT 100")
      .all()
      .map((row) => JSON.parse(String(row.body)) as Job)
  }

  nextJob(): Job | null {
    const row = this.db
      .prepare("SELECT body FROM jobs WHERE status='queued' ORDER BY rowid LIMIT 1")
      .get()
    return row ? (JSON.parse(String(row.body)) as Job) : null
  }

  enqueue(input: {
    kind: Job["kind"]
    sourceKey: string
    itemId?: string
    model?: string
    provider?: Job["provider"]
    baseUrl?: string
    reasoningEffort?: ReasoningEffort
    limit?: number
    pages?: number
  }): Job {
    const now = new Date().toISOString()
    const job: Job = {
      id: randomUUID(),
      kind: input.kind,
      status: "queued",
      sourceKey: input.sourceKey,
      itemId: input.itemId ?? null,
      model: input.model ?? null,
      provider: input.provider,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      error: null,
      createdAt: now,
      updatedAt: now,
      cursor: null,
      pages: 0,
      limit: input.limit ?? 5,
      pageBudget: input.pages ?? 3,
      coverage: "pending",
    }
    this.saveJob(job)
    return job
  }

  recover() {
    // 扫描可从事务水位重放；模型中断不能盲目重试，避免重复计费。
    const rows = this.db.prepare("SELECT body FROM jobs WHERE status='running'").all()
    for (const row of rows) {
      const job = JSON.parse(String(row.body)) as Job
      job.status = job.kind === "scan" ? "queued" : "failed"
      job.error = job.kind === "scan" ? null : "interrupted_model_outcome_unknown"
      this.saveJob(job)
    }
  }

  result(id: string): Result | null {
    const row = this.db.prepare("SELECT body FROM results WHERE id=?").get(id)
    return row ? (JSON.parse(String(row.body)) as Result) : null
  }

  saveResult(result: Result) {
    this.db
      .prepare("INSERT OR IGNORE INTO results VALUES (?, ?)")
      .run(result.id, JSON.stringify(result))
  }

  snapshot() {
    const items = this.db
      .prepare("SELECT body FROM entries ORDER BY rowid DESC LIMIT 200")
      .all()
      .map((row) => {
        const { id, sourceKey, title, url, publishedAt } = JSON.parse(
          String(row.body),
        ) as SourceEntry
        return { id, sourceKey, title, url, publishedAt }
      })
    return {
      ownerId: this.ownerId,
      sources: this.sources(),
      items,
      jobs: this.jobs(),
      results: this.db
        .prepare("SELECT body FROM results ORDER BY rowid DESC LIMIT 100")
        .all()
        .map((row) => JSON.parse(String(row.body)) as Result),
    }
  }

  issueAccess(kind: "connect" | "session"): string {
    const token = randomBytes(32).toString("base64url")
    const hash = createHash("sha256").update(token).digest("hex")
    this.db.prepare("DELETE FROM access_tokens WHERE expires < ?").run(Date.now())
    this.db
      .prepare("INSERT INTO access_tokens VALUES (?, ?, ?)")
      .run(hash, kind, Date.now() + (kind === "connect" ? 60_000 : 8 * 60 * 60_000))
    return token
  }

  checkAccess(token: string, kind: "connect" | "session"): boolean {
    const hash = createHash("sha256").update(token).digest("hex")
    // 连接票据只能消费一次；浏览器会话独立于上游 Folo 凭据。
    if (kind === "connect")
      return (
        this.db
          .prepare("DELETE FROM access_tokens WHERE hash=? AND kind=? AND expires>? RETURNING hash")
          .get(hash, kind, Date.now()) !== undefined
      )
    return (
      this.db
        .prepare("SELECT hash FROM access_tokens WHERE hash=? AND kind=? AND expires>?")
        .get(hash, kind, Date.now()) !== undefined
    )
  }

  close() {
    this.db.close()
  }
}

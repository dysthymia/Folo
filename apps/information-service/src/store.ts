import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmodSync, mkdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

import type { ConditionSet, RuleSet } from "@follow/information-core"
import { dirname } from "pathe"

import type { AIProvider } from "./ai-config"
import type { ReasoningEffort } from "./ai-reasoning"
import { ArticleRecords } from "./article-records"
import { ArticleRecordsJournal } from "./article-records-journal"
import type { ProcessingInput } from "./automation-store"
import { AutomationStore } from "./automation-store"
import { RuleContentAutomationPolicy } from "./content-automation-policy"
import { ContentDedupeStore } from "./content-dedupe"
import { ContentRoundupStore } from "./content-roundups"
import { ContentStoryStore } from "./content-stories"
import { ContentStoryPublicationStore } from "./content-story-publications"
import { ContentTagStore } from "./content-tags"
import { ExportStore } from "./export-store"
import type { Source, SourceEntry } from "./folo"
import { HiddenReadOutbox } from "./hidden-read-sync"
import { installReadRevision, readRevision } from "./processing-cache-revision"
import { ProcessingDedupeStore } from "./processing-dedupe"
import { normalizeEventMentions } from "./processing-event-mentions"
import type { EventRecallMetadata } from "./processing-event-recall"
import { ProcessingEventRegistry } from "./processing-event-registry"
import { ProcessingFeedbackStore } from "./processing-feedback"
import { progressScope, progressTargets } from "./processing-progress"
import { ProcessingReadingStore } from "./processing-reading-store"
import { resolveAIRuleSourceKeys } from "./processing-rule-scope"
import { ProcessingScheduleStore } from "./processing-schedule"
import { ProcessingSemanticStore } from "./processing-semantic-store"
import { SourceSyncStore } from "./processing-source-sync"
import { ProcessingStateStore } from "./processing-state"
import { ResearchStore } from "./research-store"
import { sqliteWriteTransaction, waitForWorkerSqliteWrite } from "./sqlite-write"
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
      "scope" in action ? categoryReferences(action.scope) : [],
    ),
  ])
}

const startupTimeoutMs = 60_000

function enableWriteAheadLogging(db: DatabaseSync) {
  const deadline = performance.now() + startupTimeoutMs
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  for (;;) {
    try {
      // 正常启动只读当前模式；首次打开旧库时，SQLite 必须在事务外独占切换日志模式。
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal")
        db.exec("PRAGMA journal_mode=WAL")
      return
    } catch (error) {
      // 两个新连接可同时发现旧模式，SQLite 对这种锁升级会直接返回 BUSY，不调用 busy_timeout。
      if (
        !(
          error instanceof Error &&
          "errcode" in error &&
          typeof error.errcode === "number" &&
          (error.errcode & 255) === 5
        ) ||
        performance.now() >= deadline
      )
        throw error
      Atomics.wait(signal, 0, 0, 25)
    }
  }
}

// 数据库只保存白名单业务字段；Folo 凭据由独立受限文件按次读取，不放进业务快照。
export class Store {
  private eventSweepOwner: string | undefined
  private readonly db: DatabaseSync
  readonly articleRecords: ArticleRecords
  readonly articleJournal: ArticleRecordsJournal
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
  readonly contentRoundups: ContentRoundupStore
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
  private scheduleSourceCache?: { version: string; scope: string; keys: string[] }

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // 网页和执行器可能同时升级大库索引，启动阶段等待另一个连接完成迁移。
    this.db = new DatabaseSync(path, { timeout: startupTimeoutMs })
    // 日志延迟打开独立库。网页查阅与 worker 写入共用日志路径，业务事务仍只使用主库。
    this.articleJournal = new ArticleRecordsJournal(
      path === ":memory:" ? path : `${path}.article-records.sqlite`,
    )
    const articleRecord = this.articleJournal.record.bind(this.articleJournal)
    try {
      if (path !== ":memory:") {
        chmodSync(path, 0o600)
        enableWriteAheadLogging(this.db)
      }
      // 所有子库共用一次启动写事务，另一进程等待迁移提交，避免从过期的读快照升级写锁。
      this.db.exec("BEGIN IMMEDIATE")
      this.db.exec(`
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
      // 内容动作共用已发布规则的条件与总开关，标签只作为候选索引。
      this.contentAutomation = new RuleContentAutomationPolicy(
        this.db,
        () => this.ownerId,
        () => this,
      )
      this.contentTags = new ContentTagStore(
        this.db,
        () => this.ownerId,
        this.contentAutomation,
        (key, id) => this.entry(key, id),
        (owner, id, basis, entry, now) =>
          this.contentRoundups.hasRecentConfirmedPeer(owner, id, basis, entry, now),
        articleRecord,
      )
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
        articleRecord,
      )
      this.articleRecords = new ArticleRecords(
        this.db,
        path,
        this.articleJournal,
        this.contentDedupe,
      )
      // 新综述只监听新标签与独立去重的变化，保留旧Story历史和暂停状态。
      this.contentStories = new ContentStoryStore(
        this.db,
        () => this.ownerId,
        this.contentAutomation,
        articleRecord,
      )
      // 成功综述独立发布为私人文章，读态和原文恢复不回写官方条目。
      this.contentStoryPublications = new ContentStoryPublicationStore(
        this.db,
        () => this.ownerId,
        this.contentAutomation,
      )
      // 汇总只读已有主题和条目元数据，独立于综述发布与原文已读同步。
      this.contentRoundups = new ContentRoundupStore(
        this.db,
        () => this.ownerId,
        this.contentAutomation,
        this.contentDedupe,
        articleRecord,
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
          // 阅读页反复读取同一动态计划时复用选源结果；业务修订号保证订阅或规则变化立即生效。
          const version = this.readVersion()
          const key = JSON.stringify(scope)
          if (
            this.scheduleSourceCache?.version === version &&
            this.scheduleSourceCache.scope === key
          )
            return [...this.scheduleSourceCache.keys]
          // 动态范围只在创建批次前展开；fixed 仍使用用户明确保存的名单。
          const keys =
            scope.mode === "rules"
              ? resolveAIRuleSourceKeys(this)
              : this.sources()
                  .filter(
                    // 限制动态计划的扫描范围，来源仍可在普通订阅中直接打开。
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
          this.scheduleSourceCache = { version, scope: key, keys }
          return [...keys]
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
      this.dedupe = new ProcessingDedupeStore(this.db, (seqs) => this.automation.inputs(seqs))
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
        this.contentRoundups,
      )
      // 首次增加版本层时迁入已有材料；新增表失败会保留旧库，不重建或清空数据。
      if (
        !this.db.prepare("SELECT 1 FROM metadata WHERE key='processing_inputs_initialized'").get()
      ) {
        for (const row of this.db.prepare("SELECT body FROM entries ORDER BY rowid").iterate())
          this.automation.capture(JSON.parse(String(row.body)) as SourceEntry)
        this.db.prepare("INSERT INTO metadata VALUES('processing_inputs_initialized','1')").run()
      }
      this.hiddenRead = new HiddenReadOutbox(this.db, this.contentTags.originalReads)
      installReadRevision(this.db)
      this.db.exec("COMMIT")
      // 迁移结束后恢复短锁等待，普通请求不继承启动阶段的长等待时间。
      this.db.exec("PRAGMA busy_timeout=5000")
    } catch (error) {
      // 关闭连接将回滚尚未完成的整个迁移，下一次启动可重新执行。
      this.db.close()
      throw error
    }
  }

  // 本连接与其他进程的写入均使读取缓存失效；事务结果不能泄漏到事务外。
  readVersion(): string {
    return readRevision(this.db, this.ownerId)
  }

  // 只登记已保存的当前决定；不会补抓来源、扩展计划范围或请求模型。
  synchronizeEvents(inputSeqs?: readonly number[]) {
    if (!this.ownerId) return
    // 每个进程/账号只做一次旧格式完整核验；后续批次只同步缺失或指针已变化的发布结果。
    const incremental = !inputSeqs && this.eventSweepOwner === this.ownerId
    const seqs = incremental
      ? this.db
          .prepare(
            `SELECT inputs.seq FROM processing_inputs inputs
          LEFT JOIN processing_event_publications publication ON publication.input_seq=inputs.seq AND publication.content_version=inputs.content_version
          WHERE inputs.current=1 AND inputs.status='succeeded' AND (publication.decision_id IS NULL OR publication.decision_id<>inputs.decision_id)`,
          )
          .all()
          .map((row) => Number(row.seq))
      : inputSeqs
    for (const { input, decision, decisionId } of this.processingState.scanPublished(seqs))
      this.events.publish(input, decision, decisionId)
    // 事务回滚后登记可能没有落库，不能把事务内扫描当作已完成的进程水位。
    if (!inputSeqs && !this.db.isTransaction) this.eventSweepOwner = this.ownerId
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

  transaction<T>(operation: () => T) {
    return sqliteWriteTransaction(this.db, operation)
  }

  waitForWrite<T>(write: () => T) {
    return waitForWorkerSqliteWrite(this.db, write)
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
      this.db
        .prepare(
          `
        UPDATE sources SET active=0 WHERE active=1 AND key NOT IN (SELECT value FROM json_each(?))
      `,
        )
        .run(JSON.stringify(sources.map((source) => source.key)))
      const insert = this.db.prepare(`
        INSERT INTO sources VALUES (?, ?, 1)
        ON CONFLICT(key) DO UPDATE SET body=excluded.body,active=1
        WHERE sources.active<>1 OR sources.body<>excluded.body
      `)
      for (const source of sources) insert.run(source.key, JSON.stringify(source))
      this.db
        .prepare(
          `INSERT INTO metadata VALUES ('source_inventory_known', '1')
          ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE metadata.value<>excluded.value`,
        )
        .run()
      // 增量同步传入时间时，来源条件快照与主来源表必须同一事务提交。
      if (syncedAt) {
        this.sourceSync.replaceSources(sources, syncedAt)
        this.sourceSync.recordInventory(syncedAt, "fresh", null)
      }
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

  progressScope(scope: Parameters<typeof progressScope>[2]) {
    return this.ownerId ? progressScope(this.db, this.ownerId, scope) : []
  }

  progressTargets(targets: Parameters<typeof progressTargets>[2]) {
    return this.ownerId ? progressTargets(this.db, this.ownerId, targets) : []
  }

  entry(sourceKey: string, id: string): SourceEntry | null {
    const row = this.db
      .prepare("SELECT body FROM entries WHERE source_key=? AND id=?")
      .get(sourceKey, id)
    if (!row) return null
    const entry = JSON.parse(String(row.body)) as SourceEntry
    // 已采集的正文也可能较旧。读取原文时，与规则使用同一份已核对的读态。
    const owner = this.ownerId
    const read = owner ? this.contentTags.originalReads.known(owner, sourceKey, id) : undefined
    if (read !== undefined) entry.read = read
    return entry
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
      this.contentTags.observeRoundupOriginal(entry)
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
    return this.articleJournal.close()
  }
}

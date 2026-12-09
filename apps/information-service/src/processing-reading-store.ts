import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { PresentationPolicy } from "@follow/information-core"
import { compileInstructions, matchConditions } from "@follow/information-core"

import type { AutomationStore, ProcessingInput } from "./automation-store"
import { contentIdentity } from "./content-identity"
import type { ContentRoundupStore } from "./content-roundups"
import type { ContentStoryPublicationStore } from "./content-story-publications"
import type { Source, SourceEntry } from "./folo"
import type {
  GeneratedFeedQuery,
  GeneratedFeedScope,
  GeneratedReaderIdentity,
  GeneratedReaderItem,
  GeneratedReaderProjection,
} from "./generated-feeds"
import {
  GENERATED_EVENTS_FEED_ID,
  generatedEventsFeed,
  GeneratedFeedStore,
  matchesGeneratedItem,
} from "./generated-feeds"
import {
  generatedMemberFacts,
  generatedPossibleHiddenSeqs,
  generatedSourceCounts,
  installGeneratedReadingInventory,
} from "./generated-reading-inventory"
import { readRevision } from "./processing-cache-revision"
import { processingRuleInput } from "./processing-context"
import type { ProcessingDecision, PublishedDecision } from "./processing-decision"
import type { ProcessingDedupeStore } from "./processing-dedupe"
import { activeDedupeActions } from "./processing-dedupe"
import { isJointAnnouncement } from "./processing-event-mentions"
import type { ProcessingScheduleConfig } from "./processing-schedule"
import type { ProcessingStateStore } from "./processing-state"
import { dedupeContentEvidence, SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD } from "./semantic-dedupe"
import { sourceText } from "./service"
import { sqliteWriteTransaction } from "./sqlite-write"
import type { Store } from "./store"
import { completeStoryMaterial } from "./story-material"
import type {
  Story,
  StoryFactKind,
  StoryReadDelta,
  StoryReadDeltaFact,
  StoryRevision,
  StoryStore,
} from "./story-store"

type ReadingPublishedEntry = {
  input: ReadingInput
  decisionId: string
  decision: Pick<
    ProcessingDecision,
    "status" | "title" | "summary" | "reason" | "labels" | "policy"
  >
}

type ReadingInput = Omit<ProcessingInput, "body"> & {
  body: Pick<
    SourceEntry,
    | "id"
    | "sourceKey"
    | "title"
    | "url"
    | "publishedAt"
    | "updatedAt"
    | "read"
    | "collected"
    | "feedId"
    | "feedKind"
  >
}

// 角色关联只需点读和遍历能力，不要求完整决定同时驻留在 Map 中。
type PublishedDecisionLookup = Pick<ReadonlyMap<number, PublishedDecision>, "get">

export type ReadingView =
  "smart" | "standalone" | "all" | "hidden" | "pending" | "skipped" | "failed" | "stories"

// 数据变化后由独立进程重建角色投影；读取最多落后库一分钟，与时间线轮询同量级。
const ROLE_REFRESH_INTERVAL_MS = 60_000
export type ReadingSnapshotAudit = {
  cutoffAt: string
  maxSeq: number
  appliedRelease: number | null
  currentDecisionId: string | null
  storyRevision: number | null
}
export type ReadingSnapshot = {
  id: string
  cutoffAt: string
  maxSeq: number
  createdAt: string
  latestAvailable: boolean
}
export type ReadingSnapshotCounts = {
  standalone: number
  stories: number
  hidden: number
  pending: number
  skipped: number
  failed: number
}
export type ReadingEntry = {
  kind: "entry"
  state: "ready"
  ordinal: number
  inputSeq: number
  sourceKey: string
  itemId: string
  title: string
  url: string | null
  read: boolean | null
  receivedAt: string
  decision: Pick<
    ProcessingDecision,
    "status" | "title" | "summary" | "reason" | "labels" | "policy"
  > & { id: string }
  audit: ReadingSnapshotAudit
}
export type ReadingStory = {
  kind: "story"
  state: "ready"
  ordinal: number
  story: Story
  revision: number
  title: string
  body: string
  audit: ReadingSnapshotAudit
}
export type ReadingRepairing = {
  kind: "entry" | "story"
  state: "repairing"
  ordinal: number
  inputSeq: number | null
  storyId: string | null
  audit: ReadingSnapshotAudit
}
export type ReadingPending = {
  kind: "entry"
  state: "pending"
  ordinal: number
  inputSeq: number
  sourceKey: string
  itemId: string
  title: string
  url: string | null
  read: boolean | null
  receivedAt: string
  status: string
  decision: null
  audit: ReadingSnapshotAudit
}
export type ReadingSnapshotItem = ReadingEntry | ReadingStory | ReadingPending | ReadingRepairing
export type ReadingSnapshotPage = {
  snapshot: ReadingSnapshot
  view: ReadingView
  offset: number
  limit: number
  total: number
  items: ReadingSnapshotItem[]
}
/**
 * 时间线角色投影。
 *
 * 阅读快照只覆盖计划的 `sourceKeys + historySince`，而时间线要覆盖全部订阅，
 * 因此角色单独投影一次：判定口径与快照一致（同一个 `entryHidden`），但范围取全部
 * current input。`hidden` 是显式隐藏，`story` 代表整篇综述、`merged` 表示内容已在
 * 别处呈现（综述的其他成员、语义去重判定的重复条目，或与成员同内容的转载），
 * `keeper` 是语义去重里保留了内容的那一条，`restored` 是被用户手动恢复、重新独立
 * 显示的条目——它优先于隐藏与并入，否则"恢复"在界面上看不出来。
 */
export type ProcessingEntryRoleKind = "hidden" | "story" | "merged" | "keeper" | "restored"
export type ProcessingEntryRole = {
  /** Folo 条目 id，渲染层用它作为角色层的键。 */
  itemId: string
  inputSeq: number
  kind: ProcessingEntryRoleKind
  /** 隐藏原因取决定自身的 reason；合并角色取综述标题或判重理由。 */
  reason: string | null
  /** `story`/`keeper` 指向被并入的成员，`merged` 指向保留了内容的那一条。 */
  relatedEntryIds: string[]
  storyId: string | null
  storyTitle: string | null
  materialCount?: number
  /** 列表携带少量元信息，悬停预览无需再请求正文或组明细。 */
  relatedEntryPreviews?: Array<{
    itemId: string
    title: string | null
    sourceTitle: string | null
    publishedAt: string | null
    url: string | null
  }>
}
export type ResearchPackReference = {
  inputSeq: number
  sourceKey: string
  itemId: string
  title: string
  url: string | null
  quote: string
}
export type ResearchPack =
  | {
      status: "ready"
      storyId: string
      revision: number
      title: string
      markdown: string
      references: ResearchPackReference[]
    }
  | {
      status: "repairing" | "missing"
      storyId: string
      revision: null
      title: null
      markdown: null
      references: []
    }

/**
 * 时间线内联综述摘要（§6 场景二）。
 *
 * 与 `ResearchPack` 的区别：研究包是「把综述交给研究流程」的输入，按来源片段平铺引用；
 * 这里是「在列表里就地读综述」，需要按句子分组引用，并给出更新时间与来源数。
 */
export type StoryDigestCitation = {
  id: string
  quote: string
  sourceKey: string
  sourceTitle: string
  sourceUrl: string | null
}
export type StoryDigestSentence = {
  id: string
  text: string
  citations: StoryDigestCitation[]
}
export type StoryDigestSource = {
  inputSeq: number
  sourceKey: string
  itemId: string
  title: string
  url: string | null
}
export type StoryDigestDeltaFact = {
  id: string
  kind: StoryFactKind
  text: string
  dependencies: string[]
  citations: StoryDigestCitation[]
}
export type StoryDigestReadDelta = Omit<StoryReadDelta, "added" | "removed" | "revised"> & {
  added: StoryDigestDeltaFact[]
  removed: StoryDigestDeltaFact[]
  revised: Array<{ before: StoryDigestDeltaFact; after: StoryDigestDeltaFact }>
}
export type StoryDigest =
  | {
      status: "ready"
      storyId: string
      revision: number
      title: string
      body: string
      updatedAt: string
      /** 参与这篇综述的来源条目数（同一来源多条按条目计）。 */
      sourceCount: number
      sources: StoryDigestSource[]
      sentences: StoryDigestSentence[]
      /** 句子中未被任何引用支撑的条数，用于提示「分歧与未证实」需人工核对。 */
      uncitedSentenceCount: number
      readDelta: StoryDigestReadDelta
    }
  | {
      status: "repairing" | "missing"
      storyId: string
      revision: null
      title: null
      body: null
      updatedAt: null
      sourceCount: 0
      sources: []
      sentences: []
      uncitedSentenceCount: 0
    }

export class ProcessingReadingError extends Error {
  constructor(
    public readonly code:
      "owner_required" | "snapshot_not_found" | "invalid_snapshot" | "invalid_pagination",
  ) {
    super(code)
    this.name = "ProcessingReadingError"
  }
}

type SnapshotMember = {
  snapshotId: string
  ordinal: number
  kind: "entry" | "story"
  inputSeq: number | null
  decisionId: string | null
  releaseVersion: number | null
  storyId: string | null
  storyRevision: number | null
  entryStatus: string | null
  hidden: boolean
  represented: boolean
}
type SnapshotRow = Record<string, unknown>

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
}

// 阅读快照只保存不可变指针和展示顺序，正文与决定仍从已验证的当前版本读取。
export class ProcessingReadingStore {
  // 每个范围只留版本和摘要；大列表由发布库存持有，避免跟着滚动历史重复常驻。
  private readonly publicationVersions = new Map<string, { inputs: string; version: string }>()
  private readonly generated: GeneratedFeedStore
  // 角色投影按指纹持久化：读取只解析已保存结果，重建交给独立进程完成。
  private roleProjection?: {
    owner: string
    fingerprint: string
    builtAt: string
    roles: ProcessingEntryRole[]
  }
  // 同一进程内限制刷新频率，避免每次轮询都拉起重建进程。
  private roleRefreshStartedAt = 0
  private roleRefreshActive = false
  private statsCache?: {
    version: string
    result: ReturnType<ProcessingReadingStore["rebuildGeneratedStats"]>
  }
  // 同一数据库版本的多页轮询共享投影；限制范围数量，避免长期保留历史分类结果。
  private generatedProjections?: {
    version: string
    pages: Map<
      string,
      {
        legacy: GeneratedReaderProjection
        publicationVersion: string
        result: GeneratedReaderProjection
      }
    >
  }
  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly automation: AutomationStore,
    private readonly processingState: ProcessingStateStore,
    private readonly stories: StoryStore,
    private readonly dedupe: ProcessingDedupeStore,
    private readonly processingScope?: () => Pick<
      ProcessingScheduleConfig,
      "sourceKeys" | "historySince"
    > | null,
    private readonly contextStore?: Pick<Store, "sourceSync" | "sources" | "subscriptionTags">,
    private readonly publications?: ContentStoryPublicationStore,
    private readonly roundups?: ContentRoundupStore,
  ) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS processing_dedupe_decisions_keep_seq
        ON processing_dedupe_decisions(keep_input_seq,config_fingerprint);
      CREATE INDEX IF NOT EXISTS processing_dedupe_decisions_hide_seq
        ON processing_dedupe_decisions(hide_input_seq,config_fingerprint);
      -- 只索引可能折叠的去重关系，按当前规则和待折叠来源查明两端。
      CREATE INDEX IF NOT EXISTS processing_dedupe_reader_candidates
        ON processing_dedupe_decisions(config_fingerprint,hide_source_key,confidence)
        WHERE duplicate=1 AND evaluation_status='decided';
      CREATE TABLE IF NOT EXISTS processing_reading_snapshots (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        cutoff_at TEXT NOT NULL,
        max_seq INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_role_projection (
        owner_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        body TEXT NOT NULL,
        built_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_reading_snapshot_members (
        snapshot_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('entry','story')),
        input_seq INTEGER,
        decision_id TEXT,
        release_version INTEGER,
        story_id TEXT,
        story_revision INTEGER,
        entry_status TEXT,
        hidden INTEGER NOT NULL,
        represented INTEGER NOT NULL,
        PRIMARY KEY(snapshot_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS processing_reading_snapshot_owner
        ON processing_reading_snapshots(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS processing_reading_snapshot_view
        ON processing_reading_snapshot_members(snapshot_id, kind, hidden, represented, ordinal);
      CREATE TABLE IF NOT EXISTS official_collection_entries (
        owner_id TEXT NOT NULL, item_id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(owner_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS official_collection_sync (
        owner_id TEXT PRIMARY KEY, synced_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_role_revision (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO processing_role_revision(id,revision) VALUES(1,0);
    `)
    // 任何可能改变角色结论的写入都递增修订号；读取据此判断投影是否过期。
    for (const table of [
      "entry_decisions",
      "processing_source_item_overrides",
      "processing_entry_overrides",
      "processing_events",
      "processing_event_members",
      "processing_event_publications",
      "stories",
      "sources",
      "source_tag_bindings",
      "x_saved_queries",
      "rule_set_releases",
    ])
      for (const event of ["insert", "update", "delete"] as const)
        db.exec(
          `CREATE TRIGGER IF NOT EXISTS processing_role_rev_${table}_${event}
           AFTER ${event.toUpperCase()} ON ${table} BEGIN
             UPDATE processing_role_revision SET revision=revision+1 WHERE id=1;
           END;`,
        )
    this.installRoleRevisionTriggers()
    installGeneratedReadingInventory(db)
    this.generated = new GeneratedFeedStore(
      db,
      ownerId,
      stories,
      (query) => this.generatedProjection(query),
      (items) => this.generatedLiveStates(items),
      publications,
      roundups,
    )
    // 早期快照表没有 pending 占位状态；迁移只追加列，不修改已固定成员。
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(processing_reading_snapshot_members)")
        .all()
        .map((row) => String((row as SnapshotRow).name)),
    )
    if (!columns.has("entry_status"))
      db.exec("ALTER TABLE processing_reading_snapshot_members ADD COLUMN entry_status TEXT")
  }

  private installRoleRevisionTriggers() {
    const installed = () =>
      this.db
        .prepare(
          `
        SELECT 1 FROM sqlite_schema WHERE name='processing_role_reference_entry_insert'
          AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name='processing_role_rev_processing_inputs_insert')
      `,
        )
        .get()
    if (installed()) return
    sqliteWriteTransaction(this.db, () => {
      if (installed()) return
      // Queue writes can affect roles only if they replace a publication or a saved keeper.
      const hasSavedKeeper = (seq: string) => `EXISTS (
        SELECT 1 FROM processing_dedupe_decisions
        WHERE keep_input_seq=${seq} AND duplicate=1 AND keep_reference=1
      )`
      const inputRole = (ref: string) =>
        `(${ref}.current=1 AND (${ref}.status='succeeded' OR ${hasSavedKeeper(`${ref}.seq`)}))`
      const inputIsSavedKeeper = (ref: string, itemId: string) => `EXISTS (
        SELECT 1 FROM processing_inputs i WHERE i.source_key=${ref}.source_key
          AND i.item_id=${ref}.${itemId} AND i.current=1 AND ${hasSavedKeeper("i.seq")}
      )`
      for (const event of ["insert", "update", "delete"] as const) {
        const refs = event === "update" ? ["OLD", "NEW"] : [event === "delete" ? "OLD" : "NEW"]
        for (const [table, role, relevant] of [
          ["processing_inputs", "input", inputRole],
          ["processing_dedupe_decisions", "dedupe", (ref: string) => `${ref}.duplicate=1`],
        ] as const)
          this.db.exec(`
            DROP TRIGGER IF EXISTS processing_role_rev_${table}_${event};
            CREATE TRIGGER IF NOT EXISTS processing_role_${role}_${event}
            AFTER ${event.toUpperCase()} ON ${table} WHEN ${refs.map(relevant).join(" OR ")}
            BEGIN UPDATE processing_role_revision SET revision=revision+1 WHERE id=1; END;
          `)
        const keeperInEntries = refs.map((ref) => inputIsSavedKeeper(ref, "id")).join(" OR ")
        const entryChanged =
          event === "insert"
            ? ` AND NOT EXISTS (SELECT 1 FROM entries e
                WHERE e.source_key=NEW.source_key AND e.id=NEW.id AND e.body=NEW.body)`
            : ""
        this.db.exec(`
          CREATE TRIGGER IF NOT EXISTS processing_role_reference_entry_${event}
          ${event === "insert" ? "BEFORE" : "AFTER"} ${event.toUpperCase()} ON entries
          WHEN (${keeperInEntries})${entryChanged}
          BEGIN UPDATE processing_role_revision SET revision=revision+1 WHERE id=1; END;
          CREATE TRIGGER IF NOT EXISTS processing_role_reference_material_${event}
          AFTER ${event.toUpperCase()} ON processing_material_state
          WHEN ${refs.map((ref) => inputIsSavedKeeper(ref, "item_id")).join(" OR ")}
          BEGIN UPDATE processing_role_revision SET revision=revision+1 WHERE id=1; END;
          CREATE TRIGGER IF NOT EXISTS processing_role_reference_withdrawal_${event}
          AFTER ${event.toUpperCase()} ON story_material_withdrawals
          WHEN ${refs.map((ref) => hasSavedKeeper(`${ref}.input_seq`)).join(" OR ")}
          BEGIN UPDATE processing_role_revision SET revision=revision+1 WHERE id=1; END;
        `)
      }
    })
  }

  generatedFeeds() {
    this.requireOwner()
    return { feeds: [generatedEventsFeed] }
  }

  contentStoryPublicationUpdates(query: GeneratedFeedScope, knownVersion: string) {
    const scope = JSON.stringify([this.requireOwner(), query])
    const inputs = JSON.stringify([this.publications?.version(), this.roundups?.version()])
    const cached = this.db.isTransaction ? undefined : this.publicationVersions.get(scope)
    if (cached?.inputs === inputs && cached.version === knownVersion)
      return { version: knownVersion, unchanged: true as const }

    const result = this.contentStoryPublications(query)
    // 其他范围的发布也可能改变底层版本；当前范围实际内容一致时仍返回小响应。
    const version = createHash("sha256").update(scope).update(JSON.stringify(result)).digest("hex")
    if (!this.db.isTransaction) {
      this.publicationVersions.delete(scope)
      this.publicationVersions.set(scope, { inputs, version })
      if (this.publicationVersions.size > 16)
        this.publicationVersions.delete(this.publicationVersions.keys().next().value!)
    }
    return version === knownVersion ? { version, unchanged: true as const } : { ...result, version }
  }

  // 两种发布共用列表范围。综述折叠已覆盖的原文，汇总折叠逐篇列出的成员。
  contentStoryPublications(query: GeneratedFeedScope, includeCoverage = true) {
    this.requireOwner()
    const sources = new Map(
      this.contextStore?.sources().map((source) => [source.key, source]) ?? [],
    )
    const requested = query.sourceKeys && new Set(query.sourceKeys)
    const scoped = (key: string) => {
      const source = sources.get(key)
      if (requested && !requested.has(key)) return false
      if (
        query.category &&
        (!source ||
          source.category !== query.category.name ||
          (query.category.view !== "all" && source.view !== query.category.view))
      )
        return false
      if (
        !query.sourceKeys &&
        !query.category &&
        typeof query.view === "number" &&
        source?.view !== query.view
      )
        return false
      // 同一份活动订阅清单覆盖全部成员，较大汇总无需逐篇再查询来源表。
      return this.contextStore ? sources.has(key) : this.sourceAvailable(key)
    }
    const available = [
      ...(this.publications?.publishedItems() ?? []),
      ...(this.roundups?.publishedItems() ?? []),
    ].filter((item) => item.sourceKeys.some(scoped))
    const items = available.filter(
      (item) =>
        matchesGeneratedItem(item, query) && (query.mode !== "collections" || item.collected),
    )
    // 统计与常规分页只取卡片，原生时间线才需要每个成员的关联。
    if (!includeCoverage) return { items, coverage: [] }
    // 私人读态过滤不能让读过综述的原文重新挤满未读列表。
    const coveredStories = new Set(
      available
        .filter((item) =>
          matchesGeneratedItem(item, { ...query, unreadOnly: false, collectedOnly: false }),
        )
        .map((item) => item.storyId),
    )
    return {
      items,
      coverage: [
        ...(this.publications?.coverage() ?? []),
        ...(this.roundups?.coverage() ?? []),
      ].filter((item) => coveredStories.has(item.storyId) && scoped(item.sourceKey)),
    }
  }

  generatedStats() {
    // 读态、订阅、规则以及汇总的时间窗口均参与版本判断。静止页面无需定时启动全库角色重建进程。
    const version = JSON.stringify([
      readRevision(this.db, this.requireOwner()),
      this.publications?.version(),
      this.roundups?.version(),
    ])
    if (!this.db.isTransaction && this.statsCache?.version === version)
      return this.statsCache.result
    const result = this.rebuildGeneratedStats()
    if (!this.db.isTransaction) this.statsCache = { version, result }
    return result
  }

  rebuildGeneratedStats() {
    const owner = this.requireOwner()
    const scope = { mode: "stories", unreadOnly: false, collectedOnly: false } as const
    const { sourceKeys, invalid } = this.generatedInventory(scope)
    if (invalid) throw new Error("entry_result_projection_not_ready")
    // 角标只统计可见的综述与汇总，无需构造原文排序、去重关系和折叠计数。
    const links = this.generatedStoryLinks(sourceKeys)
    const decisions = this.publishedLookup(
      links.flatMap(({ revision }) => revision.members.map((member) => member.inputSeq)),
    )
    const stats = { feedId: GENERATED_EVENTS_FEED_ID, total: 0, unread: 0, collected: 0 }
    for (const { story, revision } of links) {
      if (!this.revisionAvailable(revision, decisions)) continue
      stats.total++
      if (this.stories.readStatus(story.id, owner).unread) stats.unread++
      if (this.stories.isCollected(story.id, owner)) stats.collected++
    }
    for (const item of this.contentStoryPublications(scope, false).items) {
      stats.total++
      if (!item.read) stats.unread++
      if (item.collected) stats.collected++
    }
    return stats
  }

  generatedPage(query: GeneratedFeedQuery) {
    this.requireOwner()
    try {
      return this.generated.page(query)
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_generated_cursor")
        throw new ProcessingReadingError("invalid_pagination")
      if (error instanceof Error && error.message === "generated_snapshot_not_found")
        throw new ProcessingReadingError("snapshot_not_found")
      throw error
    }
  }

  // 收藏采集独立保存，不 capture 成 AI 输入，也不触发付费处理或计划范围扩大。
  replaceOfficialCollections(entries: SourceEntry[]) {
    const owner = this.requireOwner()
    this.db.exec("SAVEPOINT official_collections")
    try {
      this.db.prepare("DELETE FROM official_collection_entries WHERE owner_id=?").run(owner)
      const insert = this.db.prepare("INSERT INTO official_collection_entries VALUES(?,?,?)")
      for (const entry of entries) insert.run(owner, entry.id, JSON.stringify(entry))
      this.db
        .prepare("INSERT OR REPLACE INTO official_collection_sync VALUES(?,?)")
        .run(owner, new Date().toISOString())
      this.db.exec("RELEASE official_collections")
    } catch (error) {
      this.db.exec("ROLLBACK TO official_collections; RELEASE official_collections")
      throw error
    }
  }

  officialCollectionsSyncedAt() {
    const row = this.db
      .prepare("SELECT synced_at FROM official_collection_sync WHERE owner_id=?")
      .get(this.requireOwner())
    return row ? String(row.synced_at) : null
  }

  locateGenerated(query: GeneratedFeedQuery, target: { entryId?: string; storyId?: string }) {
    try {
      return this.generated.locate(query, target)
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_generated_cursor")
        throw new ProcessingReadingError("invalid_pagination")
      if (error instanceof Error && error.message === "generated_snapshot_not_found")
        throw new ProcessingReadingError("snapshot_not_found")
      throw error
    }
  }

  generatedEntryState(entryId: string) {
    this.requireOwner()
    // 深链先按原文身份缩小范围，不能为了打开一篇文章解析整库正文。
    const seqs = this.db
      .prepare("SELECT seq FROM processing_inputs WHERE current=1 AND item_id=? ORDER BY seq DESC")
      .all(entryId)
      .map((row) => Number(row.seq))
    const inputs = this.automation
      .inputs(seqs)
      .filter((input) => this.sourceAvailable(input.sourceKey))
    const input = inputs.sort((left, right) => right.seq - left.seq)[0]
    const published = input ? this.processingState.published([input.seq])[0] : null
    // 未发布或待补材料不可能产生展示角色，无需触发全局角色重建。
    const role =
      published && published.decision.status !== "needs_context"
        ? this.roles().find((item) => item.itemId === entryId)
        : undefined
    const status = !input
      ? "unprocessed"
      : published?.decision.status === "needs_context"
        ? "needs_context"
        : role?.kind === "hidden"
          ? "hidden"
          : published
            ? "ready"
            : input.status === "failed"
              ? "failed"
              : "pending"
    const item = input
      ? this.generatedEntryItem(
          input.body,
          input.seq,
          published?.decisionId ?? null,
          published?.decision,
          role?.storyId ? [role.storyId] : [],
        )
      : null
    return {
      entryId,
      status,
      reason: published?.decision.reason ?? role?.reason ?? null,
      item,
      target:
        status === "ready"
          ? this.locateGenerated(
              { mode: "smart", limit: 30, unreadOnly: false, collectedOnly: false, refresh: true },
              { entryId },
            )
          : null,
    }
  }

  private generatedEntryItem(
    entry: SourceEntry,
    inputSeq: number | null,
    decisionId: string | null,
    decision?: ProcessingDecision,
    storyIds: string[] = [],
  ): GeneratedReaderItem & { kind: "entry" } {
    return {
      kind: "entry",
      origin: "original",
      id: entry.id,
      inputSeq,
      sourceKey: entry.sourceKey,
      decisionId,
      storyIds,
      title: decision?.title ?? entry.title,
      summary: decision?.summary ?? "",
      publishedAt: entry.publishedAt,
      updatedAt: entry.updatedAt ?? entry.publishedAt,
      read: entry.read === true,
      collected: entry.collected === true,
      collectedAt: entry.collectedAt ?? null,
      materialCount: 1,
      topics: decision?.labels ?? [],
      sourceKeys: [entry.sourceKey],
      view: entry.view,
    }
  }

  generatedStoryState(
    storyId: string,
    changes?: { read?: boolean; collected?: boolean; revision?: number },
  ) {
    return this.generated.readerState(storyId, changes)
  }

  // 快照资格只受显式纠错或来源撤回影响；后台模型新决定不能改变已经固定的行。
  private generatedLiveStates(items: GeneratedReaderIdentity[]) {
    const ids = items.flatMap((item) =>
      item.kind === "story" && item.storyId.startsWith("ctr_") ? [item.storyId] : [],
    )
    const roundups = this.roundups?.snapshotReaderStates(ids)
    const sources = new Map<string, boolean>()
    const available = (key: string) => {
      const cached = sources.get(key)
      if (cached !== undefined) return cached
      const active = this.sourceAvailable(key)
      sources.set(key, active)
      return active
    }
    return items.map((item) => {
      if (item.kind !== "story" || !item.storyId.startsWith("ctr_"))
        return this.generatedLiveState(item)
      const state = roundups?.get(item.storyId)
      return {
        allowed: state?.revision === item.revision && item.sourceKeys.some(available),
        restored: false,
        read: state?.read ?? false,
        collected: state?.collected ?? false,
      }
    })
  }

  private generatedLiveState(item: GeneratedReaderIdentity) {
    if (item.kind === "story") {
      if (item.storyId.startsWith("cts_")) {
        // 冻结列表也须尊重当前规则；历史正文可直链读取，但范围外不能继续占列表。
        const digest = this.publications?.isPublishedAllowed(item.storyId, item.revision)
        const state = this.publications?.readerState(item.storyId)
        return {
          allowed: Boolean(digest && item.sourceKeys.some((key) => this.sourceAvailable(key))),
          restored: false,
          read: (state?.readRevision ?? 0) >= item.revision,
          collected: state?.collected ?? false,
        }
      }
      const revision = this.stories.currentSnapshot(item.storyId)
      const frozen = this.stories.revision(item.storyId, item.revision)
      return {
        allowed: Boolean(
          revision &&
          frozen &&
          this.generatedRevisionSafe(frozen) &&
          item.sourceKeys.every((key) => this.sourceAvailable(key)),
        ),
        restored: false,
        read: item.read,
        collected: item.collected,
      }
    }
    // 用户明确收藏的官方原文保持可见；AI 隐藏、待补和折叠不会撤销收藏意图。
    const collection = this.db
      .prepare(
        "SELECT json_extract(body,'$.read') AS read FROM official_collection_entries WHERE owner_id=? AND item_id=?",
      )
      .get(this.requireOwner(), item.id)
    if (item.officialCollection) {
      const state = collection ? { read: collection.read === 1 } : null
      return {
        allowed: Boolean(state),
        restored: false,
        read: state?.read === true,
        collected: Boolean(state),
      }
    }
    const override = this.db
      .prepare("SELECT mode FROM processing_source_item_overrides WHERE source_key=? AND item_id=?")
      .get(item.sourceKey, item.id)
    const entry = this.db
      .prepare(
        "SELECT json_extract(body,'$.read') AS read,json_extract(body,'$.collected') AS collected FROM entries WHERE source_key=? AND id=?",
      )
      .get(item.sourceKey, item.id)
    const state = entry
      ? { read: entry.read === 1, collected: entry.collected === 1 }
      : { read: item.read, collected: item.collected }
    return {
      allowed:
        this.sourceAvailable(item.sourceKey) &&
        override?.mode !== "hide" &&
        (item.inputSeq === null || !this.stories.isMaterialWithdrawn(item.inputSeq)),
      restored: override?.mode === "restore",
      read: state?.read === true,
      collected: state?.collected === true,
    }
  }

  // 冻结正文也要即时尊重成员撤回、人工移除和原文内容换代。
  private generatedRevisionSafe(revision: StoryRevision) {
    return revision.members.every((member) => {
      const input = this.db
        .prepare("SELECT current FROM processing_inputs WHERE seq=?")
        .get(member.inputSeq)
      const excluded = this.db
        .prepare(
          "SELECT 1 FROM story_member_exclusions WHERE story_id=? AND input_seq=? AND active=1",
        )
        .get(revision.storyId, member.inputSeq)
      return input?.current === 1 && !excluded && !this.stories.isMaterialWithdrawn(member.inputSeq)
    })
  }

  // 原文与 Story 在同一个范围内排序、过滤和折叠，不在浏览器拼接两个分页结果。
  private generatedProjection(query: GeneratedFeedScope): GeneratedReaderProjection {
    const version = readRevision(this.db, this.requireOwner())
    const key = JSON.stringify(query)
    const pages =
      !this.db.isTransaction && this.generatedProjections?.version === version
        ? this.generatedProjections.pages
        : undefined
    const cached = pages?.get(key)
    // 列表及发布版本均相同时沿用排序结果；仅新汇总变化时复用旧综述和来源统计。
    const publicationVersion = JSON.stringify([
      this.publications?.version(),
      this.roundups?.version(),
    ])
    if (cached?.publicationVersion === publicationVersion) return cached.result
    const legacy = cached?.legacy ?? this.computeGeneratedProjection(query)
    const published = this.contentStoryPublications(query, false).items
    // 冻结前排序两个完整库存；同一时间使用稳定的 ID 正序，不随时间方向翻转。
    const timeDirection = query.sortOrder === "asc" ? 1 : -1
    const timestamp = (item: GeneratedReaderItem) =>
      Date.parse((query.mode === "collections" ? item.collectedAt : null) ?? item.publishedAt)
    const compare = (a: GeneratedReaderItem, b: GeneratedReaderItem) =>
      timeDirection * (timestamp(a) - timestamp(b)) || a.id.localeCompare(b.id)
    const projection = {
      ...legacy,
      items: [...legacy.items, ...published].sort(compare),
      reservoir: [...(legacy.reservoir ?? legacy.items), ...published].sort(compare),
    }

    if (!this.db.isTransaction) {
      const next = pages ?? new Map()
      if (!next.has(key) && next.size >= 8) next.delete(next.keys().next().value!)
      next.set(key, { legacy, publicationVersion, result: projection })
      this.generatedProjections = { version, pages: next }
    }
    return projection
  }

  // 混合列表需要返回原文，只为当前来源已发布的候选取展示字段；待处理和失败数直接读来源计数。
  private smartInventory(query: GeneratedFeedScope) {
    const { sourceKeys, counts, invalid } = this.generatedInventory(query)
    const keys = JSON.stringify([...sourceKeys])
    const seqs = this.db
      .prepare(
        `SELECT seq FROM processing_inputs INDEXED BY processing_input_queue
        WHERE current=1 AND status='succeeded' AND source_key IN (SELECT value FROM json_each(?))`,
      )
      .all(keys)
      .map((row) => Number(row.seq))
    const inputs = this.readingInputs(undefined, undefined, seqs)
    const presentation = new Map(
      this.processingState.presentationRows(seqs).map((row) => [row.seq, row]),
    )
    const overrides = new Map(
      this.processingState.overrides(seqs).map((row) => [row.inputSeq, row]),
    )
    if (invalid) {
      // 旧状态摘要还未重建时，混合页仍按原决定展示；未发布原文只有人工隐藏会计入。
      const unpublished = this.db
        .prepare(
          `SELECT COUNT(*) AS hidden FROM processing_source_item_overrides o
          CROSS JOIN processing_inputs i INDEXED BY processing_input_identity
          ON i.source_key=o.source_key AND i.item_id=o.item_id AND i.current=1
          WHERE o.mode='hide' AND i.status<>'succeeded' AND o.source_key IN (SELECT value FROM json_each(?))`,
        )
        .get(keys)
      counts.hidden =
        Number(unpublished?.hidden ?? 0) +
        seqs.filter((seq) => this.entryHidden(overrides.get(seq), presentation.get(seq)?.decision))
          .length
      counts.needsContext = [...presentation.values()].filter(
        (row) => row.decision.status === "needs_context",
      ).length
    }
    const links = this.generatedStoryLinks(sourceKeys)
    const dedupeSeqs = this.generatedDedupeSeqs(query, sourceKeys)
    const allDecisions = this.publishedLookup([
      ...new Set([
        ...links.flatMap((link) => link.revision.members.map((member) => member.inputSeq)),
        ...dedupeSeqs,
      ]),
    ])
    const stories = links.filter(({ revision }) => this.revisionAvailable(revision, allDecisions))
    const merges = dedupeSeqs.length
      ? this.currentDedupeMerges(this.automation.inputs(dedupeSeqs), allDecisions)
      : []
    return { sourceKeys, counts, inputs, allDecisions, presentation, overrides, stories, merges }
  }

  private computeGeneratedProjection(
    query: GeneratedFeedScope,
    inventory?: ReturnType<ProcessingReadingStore["smartInventory"]>,
  ): GeneratedReaderProjection {
    if (query.mode !== "smart") return this.computeGeneratedMetadataProjection(query)
    const ownerId = this.requireOwner()
    inventory ??= this.smartInventory(query)
    const { sourceKeys, inputs, allDecisions, presentation, overrides, stories, merges } = inventory
    const storyIdsBySeq = new Map<number, string[]>()
    const storyItems: GeneratedReaderItem[] = []
    const storyMembers = new Map<string, number[]>()
    for (const { story, revision } of stories) {
      const members = revision.members.flatMap((member) => {
        const published = allDecisions.get(member.inputSeq)
        return published ? [published] : []
      })
      const item = this.generatedStoryItem(story, revision, members, ownerId)
      for (const member of members)
        storyIdsBySeq.set(member.input.seq, [
          ...(storyIdsBySeq.get(member.input.seq) ?? []),
          story.id,
        ])
      if (matchesGeneratedItem(item, query)) {
        storyItems.push(item)
        storyMembers.set(
          story.id,
          members
            .filter((member) => storyRepresentsWholeEntry(member, revision))
            .map((member) => member.input.seq),
        )
      }
    }
    const ready = inputs.flatMap((input): GeneratedReaderItem[] => {
      const result = presentation.get(input.seq)
      if (!result || result.decision.status === "needs_context") return []
      const latestEntry = this.db
        .prepare("SELECT body FROM entries WHERE source_key=? AND id=?")
        .get(input.sourceKey, input.itemId)
      const state = latestEntry
        ? (JSON.parse(String(latestEntry.body)) as {
            read?: boolean | null
            collected?: boolean | null
          })
        : input.body
      const item: GeneratedReaderItem = {
        kind: "entry",
        origin: "original",
        id: input.itemId,
        inputSeq: input.seq,
        sourceKey: input.sourceKey,
        decisionId: result.decisionId,
        title: result.decision.title ?? input.body.title,
        summary: result.decision.summary ?? "",
        publishedAt: input.body.publishedAt,
        updatedAt: input.body.updatedAt ?? input.body.publishedAt,
        read: state.read === true,
        collected: state.collected === true,
        materialCount: 1,
        topics: result.decision.labels,
        sourceKeys: [input.sourceKey],
        storyIds: storyIdsBySeq.get(input.seq) ?? [],
      }
      return matchesGeneratedItem(item, query) ? [item] : []
    })
    const reservoir = [...storyItems, ...ready]
    const visible = ready.filter(
      (item) =>
        item.kind === "entry" &&
        item.inputSeq !== null &&
        !this.entryHidden(overrides.get(item.inputSeq), presentation.get(item.inputSeq)?.decision),
    )
    // 单一来源页保留原文与关联；全部和分类只在当前投影已包含 Story 时折叠其成员。
    const preserveSourceEntries = query.sourceKeys?.length === 1 && !query.category
    const represented = new Set(preserveSourceEntries ? [] : [...storyMembers.values()].flat())
    let entries = visible.filter(
      (item) =>
        item.kind === "entry" &&
        item.inputSeq !== null &&
        (!represented.has(item.inputSeq) ||
          overrides.get(item.inputSeq)?.mode === "restore" ||
          presentation.get(item.inputSeq)?.decision.policy.standalone === "always"),
    )
    // 普通保留项必须已经可见；已读参考无需单篇发布，但仍须位于当前来源与分类范围。
    if (!preserveSourceEntries) {
      const visibleSeqs = new Set(
        entries.flatMap((item) => (item.kind === "entry" ? [item.inputSeq] : [])),
      )
      const merged = new Set(
        // 本次投影已核验全部决定，去重沿用同一批数据，避免重复读取原文和发布指针。
        merges
          .filter(
            (merge) =>
              (visibleSeqs.has(merge.keep.seq) ||
                // 保留方已由当前综述覆盖时，重复报道仍应沿用已有去重结果。
                represented.has(merge.keep.seq) ||
                (merge.keepReference && sourceKeys.has(merge.keep.sourceKey))) &&
              visibleSeqs.has(merge.hide.seq),
          )
          .map((merge) => merge.hide.seq),
      )
      entries = entries.filter(
        (item) =>
          item.kind !== "entry" ||
          item.inputSeq === null ||
          !merged.has(item.inputSeq) ||
          overrides.get(item.inputSeq)?.mode === "restore" ||
          presentation.get(item.inputSeq)?.decision.policy.standalone === "always",
      )
    }
    const compare = (left: GeneratedReaderItem, right: GeneratedReaderItem) =>
      Date.parse(right.publishedAt) - Date.parse(left.publishedAt) ||
      left.kind.localeCompare(right.kind) ||
      left.id.localeCompare(right.id) ||
      left.sourceKeys.join().localeCompare(right.sourceKeys.join())
    // 有阅读筛选时只为解释空列表复算未筛选库存；来源/view/category范围保持一致。
    const inventoryCounts =
      query.search ||
      query.topic ||
      query.unreadOnly ||
      query.collectedOnly ||
      query.since ||
      query.until
        ? this.computeGeneratedProjection(
            {
              ...query,
              search: undefined,
              topic: undefined,
              unreadOnly: false,
              collectedOnly: false,
              since: undefined,
              until: undefined,
            },
            inventory,
          ).counts
        : null
    const counts = inventoryCounts ?? {
      ...inventory.counts,
      folded: preserveSourceEntries ? 0 : visible.length - entries.length,
    }
    return {
      items: [...storyItems, ...entries].sort(compare),
      reservoir: reservoir.sort(compare),
      counts,
    }
  }

  // 综述与混合阅读复用同一个展示模型，材料身份和读态口径保持一致。
  private generatedStoryItem(
    story: Story,
    revision: StoryRevision,
    members: PublishedDecision[],
    ownerId: string,
  ): GeneratedReaderItem {
    const status = this.stories.readStatus(story.id, ownerId)
    // 材料数由服务器按原文身份计数，同一原帖跨订阅上下文不会重复计数。
    const materialCount = new Set(members.map((item) => contentIdentity(item.input.body))).size
    return {
      kind: "story",
      origin: "generated",
      generatedFeedId: GENERATED_EVENTS_FEED_ID,
      id: story.id,
      storyId: story.id,
      revision: revision.revision,
      substantiveRevision: revision.substantiveRevision,
      title: revision.title,
      summary: revision.body,
      publishedAt: story.createdAt,
      updatedAt: story.updatedAt,
      read: !status.unread,
      collected: this.stories.isCollected(story.id, ownerId),
      collectedAt: this.stories.collectedAt(story.id, ownerId),
      hasImportantUpdate: status.unread && status.readSubstantiveRevision > 0,
      materialCount,
      topics: [...new Set(members.flatMap((item) => item.decision.labels))].sort(),
      sourceKeys: [...new Set(members.map((item) => item.input.sourceKey))].sort(),
    }
  }

  // 空态统计按来源增量维护，普通列表刷新只需合并当前范围的计数。
  private generatedInventory(query: GeneratedFeedScope) {
    const sourceByKey = new Map(
      this.db
        .prepare("SELECT body FROM sources WHERE active=1")
        .all()
        .map((row) => {
          const source = JSON.parse(String(row.body)) as Source
          return [source.key, source] as const
        }),
    )
    // 普通订阅来自已同步的清单，X 搜索须属于当前账号；按订阅范围点读统计表。
    const savedSearches = new Set(
      this.db
        .prepare("SELECT id FROM x_saved_queries WHERE owner_id=?")
        .all(this.requireOwner())
        .map((row) => `x/search/${row.id}`),
    )
    const candidates = new Set(query.sourceKeys ?? [...sourceByKey.keys(), ...savedSearches])
    const scopedKeys = [...candidates].filter((key) => {
      const source = sourceByKey.get(key)
      if (
        key.startsWith("generated:") ||
        (key.startsWith("x/search/") ? !savedSearches.has(key) : !source)
      )
        return false
      if (query.category)
        return (
          !!source &&
          source.category === query.category.name &&
          (query.category.view === "all" || source.view === query.category.view)
        )
      return !!query.sourceKeys || typeof query.view !== "number" || source?.view === query.view
    })
    const sourceKeys = new Set<string>()
    const counts = {
      inputs: 0,
      uncovered: 0,
      hidden: 0,
      folded: 0,
      pending: 0,
      failed: 0,
      needsContext: 0,
    }
    let invalid = 0
    for (const row of generatedSourceCounts(this.db, scopedKeys)) {
      sourceKeys.add(row.sourceKey)
      counts.inputs += row.inputs
      counts.uncovered += row.uncovered
      counts.hidden += row.hidden
      counts.pending += row.pending
      counts.failed += row.failed
      counts.needsContext += row.needsContext
      invalid += row.invalid
    }
    return { sourceByKey, sourceKeys, counts, invalid }
  }

  // 只有当前范围内、可能被折叠的原文才需要核对已有去重结果及其代表；反例、过期规则不取正文。
  private generatedDedupeSeqs(query: GeneratedFeedScope, sourceKeys: ReadonlySet<string>) {
    if (!sourceKeys.size || (query.sourceKeys?.length === 1 && !query.category)) return []
    const fingerprints = activeDedupeActions(this.automation.effective().config).map(
      (action) => action.fingerprint,
    )
    if (!fingerprints.length) return []
    const rows = this.db
      .prepare(
        `SELECT keep_input_seq, hide_input_seq FROM processing_dedupe_decisions
        WHERE config_fingerprint IN (SELECT value FROM json_each(?))
          AND hide_source_key IN (SELECT value FROM json_each(?))
          AND duplicate=1 AND evaluation_status='decided' AND confidence>=?
          AND keep_item_id<>hide_item_id AND keep_input_seq>0 AND hide_input_seq>0`,
      )
      .all(
        JSON.stringify(fingerprints),
        JSON.stringify([...sourceKeys]),
        SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
      )
    return [
      ...new Set(rows.flatMap((row) => [Number(row.keep_input_seq), Number(row.hide_input_seq)])),
    ]
  }

  // 从已发布综述的成员索引出发；范围外的综述和无关原文都无需加载。
  private generatedStoryLinks(sourceKeys: ReadonlySet<string>) {
    if (!sourceKeys.size) return []
    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.story_id,s.updated_at FROM story_current_member_index m
        CROSS JOIN processing_inputs i ON i.seq=m.input_seq
        JOIN stories s ON s.id=m.story_id AND s.status='active'
        WHERE i.current=1 AND i.source_key IN (SELECT value FROM json_each(?))
        ORDER BY s.updated_at DESC,m.story_id`,
      )
      .all(JSON.stringify([...sourceKeys]))
    return rows.flatMap((row) => {
      const link = this.stories.resolveLink(String(row.story_id))
      return link.kind === "current" ? [link] : []
    })
  }

  private computeGeneratedMetadataProjection(query: GeneratedFeedScope): GeneratedReaderProjection {
    const ownerId = this.requireOwner()
    const { sourceByKey, sourceKeys, counts, invalid } = this.generatedInventory(query)
    if (invalid) throw new Error("entry_result_projection_not_ready")
    const linkedStories = this.generatedStoryLinks(sourceKeys)
    const dedupeSeqs = this.generatedDedupeSeqs(query, sourceKeys)
    const memberSeqs = linkedStories.flatMap(({ revision }) =>
      revision.members.map((member) => member.inputSeq),
    )
    // 官方收藏是独立库存，保留未处理和已失效来源的收藏；分类/view仍沿用收藏自身范围。
    const collectionEntries =
      query.mode === "collections"
        ? this.db
            .prepare("SELECT body FROM official_collection_entries WHERE owner_id=?")
            .all(ownerId)
            .map((row) => JSON.parse(String(row.body)) as SourceEntry)
            .filter(
              (entry) =>
                (!query.sourceKeys || query.sourceKeys.includes(entry.sourceKey)) &&
                (query.category || typeof query.view !== "number" || entry.view === query.view) &&
                (!query.category ||
                  ((query.category.view === "all" ||
                    sourceByKey.get(entry.sourceKey)?.view === query.category.view) &&
                    sourceByKey.get(entry.sourceKey)?.category === query.category.name)),
            )
        : []
    // 同一原帖在不同来源可能有多个当前身份，仅点查本次收藏的 ID，保留范围内最早的一条。
    const collectionSeqById = new Map<string, number>()
    if (collectionEntries.length && sourceKeys.size) {
      const rows = this.db
        .prepare(
          `SELECT item_id, MIN(seq) AS seq FROM processing_inputs INDEXED BY processing_input_item_scope
          WHERE current=1 AND item_id IN (SELECT value FROM json_each(?))
            AND source_key IN (SELECT value FROM json_each(?)) GROUP BY item_id`,
        )
        .all(
          JSON.stringify(collectionEntries.map((entry) => entry.id)),
          JSON.stringify([...sourceKeys]),
        )
      for (const row of rows) collectionSeqById.set(String(row.item_id), Number(row.seq))
    }
    const detailSeqs = [...new Set([...memberSeqs, ...dedupeSeqs, ...collectionSeqById.values()])]
    // 收尾统计可涉及数千条去重关系，范围查询也不能一次常驻这些材料的完整分析。
    const decisions = this.publishedLookup(detailSeqs)
    const storyItems: GeneratedReaderItem[] = []
    const storyIdsBySeq = new Map<number, string[]>()
    const represented = new Set<number>()
    for (const { story, revision } of linkedStories) {
      if (!this.revisionAvailable(revision, decisions)) continue
      const members = revision.members.map((member) => decisions.get(member.inputSeq)!)
      const item = this.generatedStoryItem(story, revision, members, ownerId)
      for (const member of members)
        storyIdsBySeq.set(member.input.seq, [
          ...(storyIdsBySeq.get(member.input.seq) ?? []),
          story.id,
        ])
      if (matchesGeneratedItem(item, query)) storyItems.push(item)
      // 库存计数始终在搜索、读态、主题与时间过滤前计算，无需递归重建第二次投影。
      if (query.sourceKeys?.length !== 1 || query.category)
        for (const member of members)
          if (storyRepresentsWholeEntry(member, revision)) represented.add(member.input.seq)
    }
    // 折叠只可能发生在综述成员和已确认的去重关系中，其他原文不参与这一步。
    const facts = generatedMemberFacts(this.db, [...new Set([...represented, ...dedupeSeqs])])
    const scopedFact = (seq: number) => {
      const fact = facts.get(seq)
      return fact && sourceKeys.has(fact.sourceKey) ? fact : undefined
    }
    const folded = new Set([...represented].filter((seq) => scopedFact(seq)?.foldable))
    if (dedupeSeqs.length) {
      for (const merge of this.currentDedupeMerges(this.automation.inputs(dedupeSeqs), decisions)) {
        const keep = scopedFact(merge.keep.seq)
        if (
          scopedFact(merge.hide.seq)?.foldable &&
          (represented.has(merge.keep.seq) || keep?.visible || (merge.keepReference && keep))
        )
          folded.add(merge.hide.seq)
      }
    }
    counts.folded = folded.size
    const compare = (left: GeneratedReaderItem, right: GeneratedReaderItem) =>
      Date.parse(right.publishedAt) - Date.parse(left.publishedAt) ||
      left.kind.localeCompare(right.kind) ||
      left.id.localeCompare(right.id) ||
      left.sourceKeys.join().localeCompare(right.sourceKeys.join())
    const originals = collectionEntries
      .map((entry) => {
        const seq = collectionSeqById.get(entry.id)
        const published = seq === undefined ? null : decisions.get(seq)
        return {
          ...this.generatedEntryItem(
            entry,
            seq ?? null,
            published?.decisionId ?? null,
            published?.decision,
            seq === undefined ? [] : (storyIdsBySeq.get(seq) ?? []),
          ),
          officialCollection: true as const,
        }
      })
      .filter((item) => matchesGeneratedItem(item, query))
    // 显式收藏保留每一篇原文，不因它已并入被收藏的综述而折叠。
    const items =
      query.mode === "collections"
        ? [...storyItems.filter((item) => item.collected), ...originals].sort(
            (left, right) =>
              Date.parse(right.collectedAt ?? right.publishedAt) -
                Date.parse(left.collectedAt ?? left.publishedAt) || compare(left, right),
          )
        : storyItems.sort(compare)
    return {
      items,
      reservoir: items,
      counts,
    }
  }

  // 首次读取固定一份快照；后续自动读取同一份，只有调用 refresh 才会吸收后台新结果。
  snapshot(): ReadingSnapshot {
    const ownerId = this.requireOwner()
    const row = this.db
      .prepare(
        "SELECT * FROM processing_reading_snapshots WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
      )
      .get(ownerId)
    return row ? this.snapshotFromRow(row as SnapshotRow) : this.refresh()
  }

  refresh(): ReadingSnapshot {
    const ownerId = this.requireOwner()
    const inputsInScope = this.inputsInScope()
    const seqs = inputsInScope.map((input) => input.seq)
    const publishedBySeq = this.publishedLookup(seqs)
    const presentation = new Map(
      this.processingState.presentationRows(seqs).map((item) => [item.seq, item]),
    )
    const decisions: PublishedDecisionLookup = {
      get: (seq) => {
        const item = publishedBySeq.get(seq)
        return item && this.sourceAvailable(item.input.sourceKey) ? item : undefined
      },
    }
    const overrides = new Map(
      this.processingState.overrides().map((override) => [override.inputSeq, override]),
    )
    const snapshots = this.currentStories(decisions)
    const represented = new Set(
      snapshots.flatMap(({ revision }) =>
        revision.members
          .filter((member) => storyRepresentsWholeEntry(decisions.get(member.inputSeq), revision))
          .map((member) => member.inputSeq),
      ),
    )
    const representedContent = new Set(
      inputsInScope
        .filter((input) => represented.has(input.seq))
        .map((input) => contentIdentity(input.body)),
    )
    // 语义去重合成的条目在阅读页同样不单独占位，与时间线角色保持同一口径。
    const semanticallyMerged = new Set(this.currentDedupeMerges().map((merge) => merge.hide.seq))
    const standaloneContent = new Set<string>()
    const members: Array<{
      member: Omit<SnapshotMember, "snapshotId" | "ordinal">
      sortAt: string
      sortSeq: number
    }> = []
    // 智能首页优先保留可读绑定，全部/隐藏视图仍保留每个上下文供核对规则。
    const inputs = [...inputsInScope].sort((left, right) => {
      const rank = (seq: number) => {
        const item = presentation.get(seq)
        if (overrides.get(seq)?.mode === "restore" || item?.decision.policy.standalone === "always")
          return 0
        return item && item.decision.status !== "hide" ? 1 : item ? 2 : 3
      }
      return rank(left.seq) - rank(right.seq) || right.seq - left.seq
    })
    for (const input of inputs) {
      const published = presentation.get(input.seq)
      const override = overrides.get(input.seq)
      const hidden = this.entryHidden(override, published?.decision)
      // 手动恢复的条目豁免「并入」：不因综述已覆盖或同内容已有先例而退居幕后。
      const restored = !hidden && override?.mode === "restore"
      const identity = contentIdentity(input.body)
      const duplicate = !hidden && !restored && standaloneContent.has(identity)
      if (!hidden) standaloneContent.add(identity)
      members.push({
        member: {
          kind: "entry",
          inputSeq: input.seq,
          decisionId: published?.decisionId ?? null,
          releaseVersion: input.releaseVersion,
          storyId: null,
          storyRevision: null,
          entryStatus: input.status,
          hidden,
          represented:
            (!restored &&
              published?.decision.policy.standalone !== "always" &&
              ((representedContent.has(identity) &&
                storyRepresentsWholeEntry(publishedBySeq.get(input.seq))) ||
                semanticallyMerged.has(input.seq))) ||
            duplicate,
        },
        sortAt: input.receivedAt,
        sortSeq: input.seq,
      })
    }
    for (const { story, revision } of snapshots) {
      members.push({
        member: {
          kind: "story",
          inputSeq: null,
          decisionId: null,
          releaseVersion: null,
          storyId: story.id,
          storyRevision: revision.revision,
          entryStatus: null,
          hidden: false,
          represented: true,
        },
        sortAt: revision.createdAt,
        sortSeq: Math.max(...revision.members.map((member) => member.inputSeq)),
      })
    }
    members.sort(
      (left, right) =>
        right.sortAt.localeCompare(left.sortAt) ||
        right.sortSeq - left.sortSeq ||
        left.member.kind.localeCompare(right.member.kind),
    )
    const id = randomUUID()
    const now = new Date().toISOString()
    const maxSeq = inputsInScope.reduce((max, input) => Math.max(max, input.seq), 0)
    this.db.exec("SAVEPOINT reading_snapshot")
    try {
      this.db
        .prepare("INSERT INTO processing_reading_snapshots VALUES(?,?,?,?,?)")
        .run(id, ownerId, now, maxSeq, now)
      const insert = this.db.prepare(
        `INSERT INTO processing_reading_snapshot_members(
          snapshot_id,ordinal,kind,input_seq,decision_id,release_version,story_id,story_revision,
          entry_status,hidden,represented
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      members.forEach(({ member }, ordinal) =>
        insert.run(
          id,
          ordinal,
          member.kind,
          member.inputSeq,
          member.decisionId,
          member.releaseVersion,
          member.storyId,
          member.storyRevision,
          member.entryStatus,
          Number(member.hidden),
          Number(member.represented),
        ),
      )
      this.db
        .prepare(
          `DELETE FROM processing_reading_snapshot_members WHERE snapshot_id IN (
        SELECT id FROM processing_reading_snapshots WHERE owner_id=? AND (created_at<? OR id IN (
          SELECT id FROM processing_reading_snapshots WHERE owner_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 128)))`,
        )
        .run(ownerId, new Date(Date.now() - 30 * 86400000).toISOString(), ownerId)
      this.db
        .prepare(
          `DELETE FROM processing_reading_snapshots WHERE owner_id=? AND (created_at<? OR id IN (
        SELECT id FROM processing_reading_snapshots WHERE owner_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 128))`,
        )
        .run(ownerId, new Date(Date.now() - 30 * 86400000).toISOString(), ownerId)
      this.db.exec("RELEASE reading_snapshot")
    } catch (error) {
      this.db.exec("ROLLBACK TO reading_snapshot; RELEASE reading_snapshot")
      throw error
    }
    return { id, cutoffAt: now, maxSeq, createdAt: now, latestAvailable: false }
  }

  page(input: {
    snapshotId?: string
    offset?: number
    limit?: number
    view?: ReadingView
  }): ReadingSnapshotPage {
    const offset = input.offset ?? 0
    const limit = input.limit ?? 50
    const view = input.view ?? "smart"
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    )
      throw new ProcessingReadingError("invalid_pagination")
    if (
      !["smart", "standalone", "all", "hidden", "pending", "skipped", "failed", "stories"].includes(
        view,
      )
    )
      throw new ProcessingReadingError("invalid_snapshot")
    const snapshot = input.snapshotId ? this.snapshotById(input.snapshotId) : this.snapshot()
    const where = this.viewWhere(view)
    const total = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM processing_reading_snapshot_members WHERE snapshot_id=? AND ${where}`,
        )
        .get(snapshot.id)!.count,
    )
    const rows = this.db
      .prepare(
        `SELECT * FROM processing_reading_snapshot_members WHERE snapshot_id=? AND ${where}
         ORDER BY ordinal LIMIT ? OFFSET ?`,
      )
      .all(snapshot.id, limit, offset)
      .map((row) => this.memberFromRow(row as SnapshotRow))
    const entryIds = rows.flatMap((row) =>
      row.kind === "entry" && row.inputSeq !== null ? [row.inputSeq] : [],
    )
    const pageInputs = new Map(
      this.readingInputs(undefined, undefined, entryIds).map((item) => [item.seq, item]),
    )
    const pageEntries = new Map<number, ReadingPublishedEntry>()
    for (const item of this.processingState.presentationRows(entryIds)) {
      const input = pageInputs.get(item.seq)
      if (input)
        pageEntries.set(item.seq, { input, decisionId: item.decisionId, decision: item.decision })
    }
    const storySeqs = rows.flatMap((row) =>
      row.kind === "story" && row.storyId && row.storyRevision
        ? (this.stories
            .revision(row.storyId, row.storyRevision)
            ?.members.map((member) => member.inputSeq) ?? [])
        : [],
    )
    const pointers = this.pagePointerLookup(storySeqs)
    return {
      snapshot,
      view,
      offset,
      limit,
      total,
      items: rows.map((row) => this.readMember(row, snapshot, pageInputs, pageEntries, pointers)),
    }
  }

  counts(snapshotId?: string): ReadingSnapshotCounts {
    const snapshot = snapshotId ? this.snapshotById(snapshotId) : this.snapshot()
    const count = (where: string) =>
      Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM processing_reading_snapshot_members WHERE snapshot_id=? AND ${where}`,
          )
          .get(snapshot.id)!.count,
      )
    // 汇总只读取固定快照成员，刷新前不会被后台新输入或新决定改变。
    return {
      standalone: count(this.viewWhere("standalone")),
      stories: count(this.viewWhere("stories")),
      hidden: count(this.viewWhere("hidden")),
      pending: count(this.viewWhere("pending")),
      skipped: count(this.viewWhere("skipped")),
      failed: count(this.viewWhere("failed")),
    }
  }

  /**
   * 时间线内联综述摘要。判定口径与 `researchPack` 完全一致（同一个 `resolveLink` 与
   * `revisionAvailable`），只是把引用按句子分组，并补上更新时间与来源数。
   */
  storyDigest(storyId: string, requestedRevision?: number): StoryDigest {
    const owner = this.requireOwner()
    if (!isUuid(storyId)) throw new ProcessingReadingError("invalid_snapshot")
    const unavailable = (status: "repairing" | "missing"): StoryDigest => ({
      status,
      storyId,
      revision: null,
      title: null,
      body: null,
      updatedAt: null,
      sourceCount: 0,
      sources: [],
      sentences: [],
      uncitedSentenceCount: 0,
    })
    const link = this.stories.resolveLink(storyId)
    if (link.kind === "missing") return unavailable("missing")
    if (link.kind !== "current") return unavailable("repairing")
    // 正文跟随列表冻结版本；材料撤回或输入失效时仍即时拒绝旧版本阅读。
    const revision =
      requestedRevision === undefined
        ? link.revision
        : this.stories.revision(storyId, requestedRevision)
    if (!revision) return unavailable("missing")
    if (!this.generatedRevisionSafe(revision)) return unavailable("repairing")
    if (revision.sourceSpans.some((span) => this.stories.isMaterialWithdrawn(span.inputSeq)))
      return unavailable("repairing")
    const decisionBySeq = new Map(
      this.processingState
        .published(revision.members.map((member) => member.inputSeq))
        .map((published) => [published.input.seq, published]),
    )
    if (!this.revisionAvailable(revision, decisionBySeq)) return unavailable("repairing")

    const sourceBySeq = new Map<number, StoryDigestSource>()
    for (const span of revision.sourceSpans) {
      if (sourceBySeq.has(span.inputSeq)) continue
      const input = decisionBySeq.get(span.inputSeq)?.input
      if (!input) continue
      sourceBySeq.set(span.inputSeq, {
        inputSeq: input.seq,
        sourceKey: input.sourceKey,
        itemId: input.itemId,
        title: input.body.title,
        url: input.body.url,
      })
    }
    const spanById = new Map(revision.sourceSpans.map((span) => [span.id, span]))
    const sentences = revision.sentences.map((sentence) => ({
      id: sentence.id,
      text: sentence.text,
      citations: sentence.citationIds.flatMap((citationId) => {
        const citation = revision.citations.find((item) => item.id === citationId)
        const span = citation ? spanById.get(citation.sourceSpanId) : undefined
        const input = span ? decisionBySeq.get(span.inputSeq)?.input : undefined
        if (!citation || !span || !input) return []
        return [
          {
            id: citation.id,
            quote: span.quote,
            sourceKey: input.sourceKey,
            sourceTitle: input.body.title,
            sourceUrl: input.body.url,
          },
        ]
      }),
    }))
    const delta = this.stories.readDelta(storyId, owner, revision.revision)
    const revisions = new Map<number, StoryRevision>([[revision.revision, revision]])
    const deltaFact = (fact: StoryReadDeltaFact): StoryDigestDeltaFact => {
      const snapshot = revisions.get(fact.revision) ?? this.stories.revision(storyId, fact.revision)
      if (snapshot) revisions.set(fact.revision, snapshot)
      return {
        id: fact.id,
        kind: fact.kind,
        text: fact.text,
        dependencies: fact.dependsOnFactIds.flatMap((id) => {
          const dependency = snapshot?.facts.find((item) => item.id === id)
          return dependency ? [dependency.text] : []
        }),
        // 旧事实仍可说明移除范围，但失效或撤回材料不能再次暴露原文摘引。
        citations: fact.citationIds.flatMap((id) => {
          const citation = snapshot?.citations.find((item) => item.id === id)
          const span = snapshot?.sourceSpans.find((item) => item.id === citation?.sourceSpanId)
          const published = span ? decisionBySeq.get(span.inputSeq) : undefined
          const input = published?.input
          const member = snapshot?.members.find((item) => item.inputSeq === span?.inputSeq)
          if (
            !span ||
            !input ||
            published?.decisionId !== member?.decisionId ||
            !this.sourceAvailable(input.sourceKey) ||
            this.stories.isMaterialWithdrawn(span.inputSeq)
          )
            return []
          return [
            {
              id,
              quote: span.quote,
              sourceKey: input.sourceKey,
              sourceTitle: input.body.title,
              sourceUrl: input.body.url,
            },
          ]
        }),
      }
    }
    return {
      status: "ready",
      storyId,
      revision: revision.revision,
      readDelta: {
        ...delta,
        added: delta.added.map(deltaFact),
        removed: delta.removed.map(deltaFact),
        revised: delta.revised.map(({ before, after }) => ({
          before: deltaFact(before),
          after: deltaFact(after),
        })),
      },
      title: revision.title,
      body: revision.body,
      updatedAt: revision.createdAt,
      sourceCount: new Set(
        [...sourceBySeq.keys()].flatMap((seq) => {
          const input = decisionBySeq.get(seq)?.input
          return input ? [contentIdentity(input.body)] : []
        }),
      ).size,
      sources: [...sourceBySeq.values()],
      sentences,
      uncitedSentenceCount: sentences.filter((sentence) => sentence.citations.length === 0).length,
    }
  }

  researchPack(storyId: string): ResearchPack {
    this.requireOwner()
    if (!isUuid(storyId)) throw new ProcessingReadingError("invalid_snapshot")
    const link = this.stories.resolveLink(storyId)
    if (link.kind === "missing")
      return {
        status: "missing",
        storyId,
        revision: null,
        title: null,
        markdown: null,
        references: [],
      }
    if (link.kind !== "current")
      return {
        status: "repairing",
        storyId,
        revision: null,
        title: null,
        markdown: null,
        references: [],
      }
    const decisionBySeq = new Map(
      this.processingState
        .published(link.revision.members.map((member) => member.inputSeq))
        .map((published) => [published.input.seq, published]),
    )
    if (!this.revisionAvailable(link.revision, decisionBySeq))
      return {
        status: "repairing",
        storyId,
        revision: null,
        title: null,
        markdown: null,
        references: [],
      }
    const references = link.revision.sourceSpans.flatMap((span) => {
      const input = decisionBySeq.get(span.inputSeq)?.input
      if (!input) return []
      return [
        {
          inputSeq: input.seq,
          sourceKey: input.sourceKey,
          itemId: input.itemId,
          title: input.body.title,
          url: input.body.url,
          quote: span.quote,
        },
      ]
    })
    const markdown = [
      `# ${link.revision.title}`,
      "",
      link.revision.body,
      "",
      "## 来源",
      ...references.map((reference) =>
        reference.url
          ? `- [${reference.title}](${reference.url})：${reference.quote}`
          : `- ${reference.title}：${reference.quote}`,
      ),
    ].join("\n")
    return {
      status: "ready",
      storyId,
      revision: link.revision.revision,
      title: link.revision.title,
      markdown,
      references,
    }
  }

  /**
   * 时间线角色投影；与阅读快照无关，只共用隐藏判定。
   * 未拿到发布的 input 不产生角色，时间线在服务端给出结论前保持原样。
   *
   * 全量重建需要读取所有已发布决定（可达数百 MB），不能放在请求线程上。
   * 读取只解析已保存的投影；数据变化时返回上一版并异步重建。
   */
  roles(): ProcessingEntryRole[] {
    return this.readRoleProjection().roles.map((role) => ({
      ...role,
      relatedEntryIds: [...role.relatedEntryIds],
      ...(role.relatedEntryPreviews
        ? { relatedEntryPreviews: role.relatedEntryPreviews.map((entry) => ({ ...entry })) }
        : {}),
    }))
  }

  /** 详情按包含关系索引核验本组，不受全库角色缓存或无关后台写入影响。 */
  duplicateRoles(inputSeq: number): ProcessingEntryRole[] {
    if (!this.ownerId()) return []
    const latest = this.automation.releases()[0]
    if (!latest) return []
    const fingerprints = activeDedupeActions(this.automation.release(latest.version)).map(
      (action) => action.fingerprint,
    )
    if (fingerprints.length === 0) return []
    // 双向遍历覆盖包含链、竞争代表和环；UNION 去重保证环不会无限递归。
    const component = this.db
      .prepare(
        `
        WITH RECURSIVE related(seq) AS (
          SELECT ?
          UNION
          SELECT relation.hide_input_seq FROM processing_dedupe_decisions relation
          JOIN related ON relation.keep_input_seq=related.seq
          WHERE relation.config_fingerprint IN (SELECT value FROM json_each(?))
            AND relation.duplicate=1
            AND relation.confidence>=? AND relation.hide_input_seq IS NOT NULL
          UNION
          SELECT relation.keep_input_seq FROM processing_dedupe_decisions relation
          JOIN related ON relation.hide_input_seq=related.seq
          WHERE relation.config_fingerprint IN (SELECT value FROM json_each(?))
            AND relation.duplicate=1
            AND relation.confidence>=? AND relation.keep_input_seq IS NOT NULL
        ) SELECT seq FROM related
      `,
      )
      .all(
        inputSeq,
        JSON.stringify(fingerprints),
        SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
        JSON.stringify(fingerprints),
        SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
      )
      .map((row) => Number(row.seq))
    // 综述及同正文转载优先于语义折叠；补齐综述材料指针，复用同一套角色判定。
    // 这里只取成员索引中的原文，不扫描时间线中全部尚未处理的材料。
    const storySeqs = this.db
      .prepare("SELECT DISTINCT input_seq FROM story_current_member_index")
      .all()
      .map((row) => Number(row.input_seq))
    const roles = this.buildRoles(
      this.automation.inputs([...new Set([...component, ...storySeqs])]),
    )
    const keeper = roles.find((role) => role.inputSeq === inputSeq && role.kind === "keeper")
    return keeper
      ? [
          keeper,
          ...roles.filter(
            (role) =>
              role.kind === "merged" &&
              !role.storyId &&
              keeper.relatedEntryIds.includes(role.itemId) &&
              role.relatedEntryIds.includes(keeper.itemId),
          ),
        ]
      : []
  }

  private readRoleProjection() {
    const owner = this.ownerId()
    if (!owner) return { builtAt: "", roles: [] as ProcessingEntryRole[] }
    const rebuild = () => {
      this.rebuildRoleProjection()
      return this.roleProjection ?? { builtAt: "", roles: [] as ProcessingEntryRole[] }
    }
    // 测试库数据量小且要求在写入后立刻读到新角色，保留同步重建。
    if (process.env.VITEST) return rebuild()
    const row = this.db
      .prepare(
        `SELECT fingerprint,built_at,
          CASE WHEN built_at IS NOT ? OR fingerprint IS NOT ? THEN body END AS body
        FROM processing_role_projection WHERE owner_id=?`,
      )
      .get(
        this.roleProjection?.owner === owner ? this.roleProjection.builtAt : null,
        this.roleProjection?.fingerprint ?? null,
        owner,
      )
    // 首次运行还没有投影，同步建一次；此后读取都不再重建。
    if (!row) return rebuild()
    const builtAt = String(row.built_at)
    const projection =
      row.body === null
        ? this.roleProjection!
        : {
            owner,
            fingerprint: String(row.fingerprint),
            builtAt,
            roles: JSON.parse(String(row.body)) as ProcessingEntryRole[],
          }
    this.roleProjection = projection
    // 交给独立进程重建，请求线程只返回上一版，避免几十秒的同步读取。
    if (String(row.fingerprint) !== this.roleFingerprint()) this.requestRoleProjectionRefresh()
    return projection
  }

  // 覆盖之前捕获故事与去重闭包；故事失效会清除成员索引，不能等修改后再查。
  roleAffectedInputSeqs(inputSeqs: readonly number[]) {
    const inputs = this.readingInputs()
    const identities = new Map<string, number[]>()
    const identityBySeq = new Map<number, string>()
    for (const input of inputs) {
      const identity = contentIdentity(input.body)
      identityBySeq.set(input.seq, identity)
      const group = identities.get(identity) ?? []
      group.push(input.seq)
      identities.set(identity, group)
    }
    const stories = new Map<string, number[]>()
    const storiesBySeq = new Map<number, string[]>()
    for (const row of this.db
      .prepare("SELECT story_id,input_seq FROM story_current_member_index")
      .all()) {
      const storyId = String(row.story_id),
        seq = Number(row.input_seq)
      const members = stories.get(storyId) ?? []
      members.push(seq)
      stories.set(storyId, members)
      const links = storiesBySeq.get(seq) ?? []
      links.push(storyId)
      storiesBySeq.set(seq, links)
    }
    const latest = this.automation.releases()[0]
    const fingerprints = latest
      ? activeDedupeActions(this.automation.release(latest.version)).map(
          (action) => action.fingerprint,
        )
      : []
    const expand = this.db.prepare(`WITH RECURSIVE related(seq) AS (
      SELECT value FROM json_each(?)
      UNION SELECT d.hide_input_seq FROM processing_dedupe_decisions d JOIN related r ON d.keep_input_seq=r.seq
        WHERE d.config_fingerprint IN (SELECT value FROM json_each(?)) AND d.duplicate=1 AND d.confidence>=? AND d.hide_input_seq IS NOT NULL
      UNION SELECT d.keep_input_seq FROM processing_dedupe_decisions d JOIN related r ON d.hide_input_seq=r.seq
        WHERE d.config_fingerprint IN (SELECT value FROM json_each(?)) AND d.duplicate=1 AND d.confidence>=? AND d.keep_input_seq IS NOT NULL
      ) SELECT seq FROM related`)
    const found = new Set(inputSeqs)
    let frontier = [...found]
    while (frontier.length) {
      const batch = frontier
      frontier = []
      const enqueue = (seq: number) => {
        if (!found.has(seq)) {
          found.add(seq)
          frontier.push(seq)
        }
      }
      for (const seq of batch) {
        const identity = identityBySeq.get(seq)
        if (identity) for (const member of identities.get(identity) ?? []) enqueue(member)
        for (const story of storiesBySeq.get(seq) ?? [])
          for (const member of stories.get(story) ?? []) enqueue(member)
      }
      if (fingerprints.length)
        for (const row of expand.all(
          JSON.stringify(batch),
          JSON.stringify(fingerprints),
          SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
          JSON.stringify(fingerprints),
          SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
        ))
          enqueue(Number(row.seq))
    }
    return [...found].sort((a, b) => a - b)
  }

  // 调用方在覆盖写入前记录指纹，以免局部更新误标记其他旧角色为最新。
  projectionFingerprint() {
    return this.roleFingerprint()
  }

  /** 重建并持久化角色投影；供独立重建进程和测试调用。 */
  rebuildRoleProjection(affectedInputSeqs?: readonly number[], previousFingerprint?: string) {
    const owner = this.ownerId()
    const startedAt = Date.now()
    if (!owner) return { ownerId: null, roles: 0, changed: false, durationMs: 0 }
    const fingerprint = this.roleFingerprint()
    // 数据没变就不重复读取全部决定；执行器每轮都能安全调用。
    const existing = this.db
      .prepare("SELECT fingerprint,body,built_at FROM processing_role_projection WHERE owner_id=?")
      .get(owner)
    if (existing && String(existing.fingerprint) === fingerprint) {
      const builtAt = String(existing.built_at)
      if (
        this.roleProjection?.owner !== owner ||
        this.roleProjection.builtAt !== builtAt ||
        this.roleProjection.fingerprint !== fingerprint
      )
        this.roleProjection = {
          owner,
          fingerprint,
          builtAt,
          roles: JSON.parse(String(existing.body)) as ProcessingEntryRole[],
        }
      return {
        ownerId: owner,
        roles: this.roleProjection.roles.length,
        changed: false,
        durationMs: 0,
      }
    }
    // 首次初始化仍需完整投影；已有投影只重算旧、新闭包并保留无关角色。
    const affected =
      affectedInputSeqs && existing ? this.roleAffectedInputSeqs(affectedInputSeqs) : undefined
    const affectedSet = affected ? new Set(affected) : null
    const roles =
      affected && existing
        ? [
            ...(JSON.parse(String(existing.body)) as ProcessingEntryRole[]).filter(
              (role) => !affectedSet!.has(role.inputSeq),
            ),
            ...this.buildRoles(this.automation.inputs(affected)),
          ].sort((a, b) => a.inputSeq - b.inputSeq)
        : this.buildRoles()
    const savedFingerprint =
      affected && existing && String(existing.fingerprint) !== previousFingerprint
        ? String(existing.fingerprint)
        : fingerprint
    const builtAt = new Date().toISOString()
    // A manual override may have published a newer projection while this process was rebuilding.
    const save = this.db
      .prepare(
        `INSERT INTO processing_role_projection VALUES(?,?,?,?)
        ON CONFLICT(owner_id) DO UPDATE SET fingerprint=excluded.fingerprint,
          body=excluded.body,built_at=excluded.built_at
        WHERE ? OR (processing_role_projection.built_at IS ?
          AND processing_role_projection.fingerprint IS ?)`,
      )
      .run(
        owner,
        savedFingerprint,
        JSON.stringify(roles),
        builtAt,
        Number(affected !== undefined),
        existing?.built_at ?? null,
        existing?.fingerprint ?? null,
      )
    const changed = Number(save.changes) > 0
    if (changed) this.roleProjection = { owner, fingerprint: savedFingerprint, builtAt, roles }
    return {
      ownerId: owner,
      roles: roles.length,
      changed,
      durationMs: Date.now() - startedAt,
    }
  }

  // 角色只依赖这些表；触发器把任何写入折算成一个跨进程可比的修订号。
  private roleFingerprint() {
    const row = this.db
      .prepare("SELECT revision FROM processing_role_revision WHERE id=1")
      .get() as { revision?: number } | undefined
    return JSON.stringify([this.ownerId(), Number(row?.revision ?? 0)])
  }

  requestRoleProjectionRefresh() {
    if (process.env.VITEST || this.roleRefreshActive) return
    const entry = process.argv[1] ?? ""
    if (!/\.(?:mjs|js)$/u.test(entry)) return
    const owner = this.ownerId()
    if (!owner) return
    const now = Date.now()
    if (now - this.roleRefreshStartedAt < ROLE_REFRESH_INTERVAL_MS) return
    // 新发布指纹已落库时直接跳过，避免仅因一次轮询或调度结案反复派生子进程。
    if (
      this.db
        .prepare("SELECT 1 FROM processing_role_projection WHERE owner_id=? AND fingerprint=?")
        .get(owner, this.roleFingerprint())
    )
      return
    this.roleRefreshStartedAt = now
    try {
      const child = spawn(process.execPath, [entry, "rebuild-projections", "roles"], {
        detached: true,
        stdio:
          process.env.FOLO_INFORMATION_PROCESS_ROLE === "worker"
            ? ["ignore", "inherit", "ignore"]
            : "ignore",
      })
      this.roleRefreshActive = true
      const settled = () => {
        this.roleRefreshActive = false
      }
      child.once("error", settled)
      child.once("close", settled)
      child.unref()
    } catch {
      // 拉不起子进程时保留上一版投影，下一次轮询再试。
    }
  }

  private roleCandidateInputs() {
    // Use publication pointers and presentation fields to find potential roles.
    // The existing role builder still verifies every decision and relationship.
    const seqs = new Set(generatedPossibleHiddenSeqs(this.db))
    for (const row of this.db
      .prepare(
        `
      SELECT i.seq FROM processing_source_item_overrides o
      CROSS JOIN processing_inputs i ON i.source_key=o.source_key AND i.item_id=o.item_id
      WHERE i.current=1 AND i.status='succeeded' AND o.mode IN ('hide','restore')
    `,
      )
      .all())
      seqs.add(Number(row.seq))
    const storySeqs = this.db
      .prepare("SELECT DISTINCT input_seq FROM story_current_member_index")
      .all()
      .map((row) => Number(row.input_seq))
    if (storySeqs.length) {
      for (const seq of storySeqs) seqs.add(seq)
      const storyIdentities = new Set(
        this.readingInputs(undefined, undefined, storySeqs).map(({ body }) =>
          contentIdentity(body),
        ),
      )
      // A syndicated copy can have a different raw link or source. Retain normalized identity matching.
      for (const input of this.readingInputs(undefined, undefined, undefined, true))
        if (storyIdentities.has(contentIdentity(input.body))) seqs.add(input.seq)
    }
    const fingerprints = activeDedupeActions(this.automation.effective().config).map(
      (action) => action.fingerprint,
    )
    if (fingerprints.length)
      for (const row of this.db
        .prepare(
          `
        SELECT keep_input_seq,hide_input_seq FROM processing_dedupe_decisions
        WHERE config_fingerprint IN (SELECT value FROM json_each(?))
          AND duplicate=1 AND evaluation_status='decided' AND confidence>=?
      `,
        )
        .all(JSON.stringify(fingerprints), SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD)) {
        if (row.keep_input_seq !== null) seqs.add(Number(row.keep_input_seq))
        if (row.hide_input_seq !== null) seqs.add(Number(row.hide_input_seq))
      }
    return this.automation.inputs([...seqs])
  }

  private buildRoles(scopedInputs?: ProcessingInput[]): ProcessingEntryRole[] {
    if (!this.ownerId()) return []
    const inputs = scopedInputs ?? this.roleCandidateInputs()
    const inputSeqs = inputs.map((input) => input.seq)
    const publishedBySeq = scopedInputs
      ? new Map(this.processingState.published(inputSeqs).map((value) => [value.input.seq, value]))
      : this.publishedLookup(inputSeqs)
    const inputBySeq = new Map(inputs.map((input) => [input.seq, input]))
    const inputByItem = new Map(inputs.map((input) => [input.itemId, input]))
    const sourceTitles = new Map(
      (this.contextStore?.sources() ?? []).map((source) => [source.key, source.title]),
    )
    const overrides = new Map(
      this.processingState.overrides(inputSeqs).map((override) => [override.inputSeq, override]),
    )
    const hiddenBySeq = new Map(
      inputs.map((input) => [
        input.seq,
        this.entryHidden(overrides.get(input.seq), publishedBySeq.get(input.seq)?.decision),
      ]),
    )
    const roles = new Map<number, ProcessingEntryRole>()
    // 显式隐藏优先：它是用户能看见、也能用覆盖改回来的结果。
    for (const input of inputs) {
      const published = publishedBySeq.get(input.seq)
      if (!published || !hiddenBySeq.get(input.seq)) continue
      roles.set(input.seq, {
        itemId: input.itemId,
        inputSeq: input.seq,
        kind: "hidden",
        reason: published.decision.reason,
        relatedEntryIds: [],
        storyId: null,
        storyTitle: null,
      })
    }

    // 每条可用 Story：成员按输入序号排序，最新的一条代表整篇综述。
    type RoleStory = { storyId: string; title: string; memberSeqs: number[] }
    const stories: RoleStory[] = this.currentStories(publishedBySeq)
      .map(({ story, revision }) => ({
        storyId: story.id,
        title: revision.title,
        memberSeqs: revision.members
          .map((member) => member.inputSeq)
          .filter(
            (seq) =>
              inputBySeq.has(seq) &&
              !hiddenBySeq.get(seq) &&
              storyRepresentsWholeEntry(publishedBySeq.get(seq), revision),
          )
          .sort((left, right) => left - right),
      }))
      .filter((story) => story.memberSeqs.length > 0)
    const storyByRepresentative = new Map<number, RoleStory>()
    const mergedInto = new Map<number, number>()
    for (const story of stories) {
      const representativeSeq = story.memberSeqs.at(-1)!
      storyByRepresentative.set(representativeSeq, story)
      for (const seq of story.memberSeqs) {
        if (seq !== representativeSeq) mergedInto.set(seq, representativeSeq)
      }
    }

    // 与成员同内容的转载不再单独占位；`always` 例外优先级更高。
    const storyByContent = new Map<string, number>()
    for (const story of stories) {
      const representativeSeq = story.memberSeqs.at(-1)!
      for (const seq of story.memberSeqs) {
        const input = inputBySeq.get(seq)
        if (input) storyByContent.set(contentIdentity(input.body), representativeSeq)
      }
    }
    for (const input of inputs) {
      if (roles.has(input.seq) || mergedInto.has(input.seq)) continue
      const published = publishedBySeq.get(input.seq)
      if (!published || !storyRepresentsWholeEntry(published)) continue
      const representativeSeq = storyByContent.get(contentIdentity(input.body))
      if (representativeSeq === undefined || representativeSeq === input.seq) continue
      mergedInto.set(input.seq, representativeSeq)
    }

    const mergedEntryIds = new Map<number, string[]>()
    for (const [seq, representativeSeq] of mergedInto) {
      const story = storyByRepresentative.get(representativeSeq)!
      roles.set(seq, {
        itemId: inputBySeq.get(seq)!.itemId,
        inputSeq: seq,
        kind: "merged",
        reason: story.title,
        relatedEntryIds: [inputBySeq.get(representativeSeq)!.itemId],
        storyId: story.storyId,
        storyTitle: story.title,
      })
      mergedEntryIds.set(representativeSeq, [
        ...(mergedEntryIds.get(representativeSeq) ?? []),
        inputBySeq.get(seq)!.itemId,
      ])
    }
    for (const [representativeSeq, story] of storyByRepresentative) {
      roles.set(representativeSeq, {
        itemId: inputBySeq.get(representativeSeq)!.itemId,
        inputSeq: representativeSeq,
        kind: "story",
        reason: story.title,
        // 同一原帖可能来自多个来源，条目级去重后再交给角标。
        relatedEntryIds: [...new Set(mergedEntryIds.get(representativeSeq) ?? [])],
        storyId: story.storyId,
        storyTitle: story.title,
      })
    }

    // 综述成员和代表保留原角色；其他重复报道可沿保留方的关系折叠到同一综述入口。
    // 先建立隐藏条目到保留条目的有向关系，再解析最终代表；逐条写角色会让包含链依赖判定顺序。
    const directMerges = new Map<number, ReturnType<typeof this.currentDedupeMerges>[number]>()
    const orderedMerges = this.currentDedupeMerges(inputs, publishedBySeq).sort(
      (left, right) =>
        right.confidence - left.confidence ||
        left.keep.seq - right.keep.seq ||
        left.hide.seq - right.hide.seq,
    )
    for (const merge of orderedMerges) {
      const keepSeq = merge.keep.seq
      const hideSeq = merge.hide.seq
      if (hideSeq === keepSeq || directMerges.has(hideSeq)) continue
      if (roles.has(hideSeq) || mergedInto.has(hideSeq)) continue
      if ((roles.has(keepSeq) || mergedInto.has(keepSeq)) && !roles.get(keepSeq)?.storyId) continue
      if (hiddenBySeq.get(hideSeq) || hiddenBySeq.get(keepSeq)) continue
      if (!inputBySeq.has(hideSeq) || !inputBySeq.has(keepSeq)) continue
      // `always` 是用户显式要求保留的例外，优先级高于语义判定。
      if (publishedBySeq.get(hideSeq)?.decision.policy.standalone === "always") continue
      directMerges.set(hideSeq, merge)
    }
    const keeperMergedIds = new Map<number, string[]>()
    for (const [hideSeq, merge] of directMerges) {
      let keepSeq = merge.keep.seq
      const path = [merge]
      const visited = new Set([hideSeq])
      while (directMerges.has(keepSeq) && !visited.has(keepSeq)) {
        visited.add(keepSeq)
        const next = directMerges.get(keepSeq)!
        path.push(next)
        keepSeq = next.keep.seq
      }
      // 矛盾判定形成环时没有可见代表，不能把环中所有原文隐藏。
      if (visited.has(keepSeq)) continue
      const hideInput = inputBySeq.get(hideSeq)!
      // 去重保留方可能已经是综述成员，导航应指向可见代表，不能指向已折叠的原文。
      const storyRepresentativeSeq = mergedInto.get(keepSeq) ?? keepSeq
      const story = storyByRepresentative.get(storyRepresentativeSeq)
      const keepInput = inputBySeq.get(story ? storyRepresentativeSeq : keepSeq)!
      roles.set(hideSeq, {
        itemId: hideInput.itemId,
        inputSeq: hideSeq,
        kind: "merged",
        // 逐段展示实际比较对象；包含链的单条边不能冒充与最终代表的直接比较。
        reason: path
          .map((edge) =>
            [`《${edge.hide.body.title}》 → 《${edge.keep.body.title}》`, edge.reason]
              .filter(Boolean)
              .join("\n"),
          )
          .join("\n\n"),
        relatedEntryIds: [keepInput.itemId],
        storyId: story?.storyId ?? null,
        storyTitle: story?.title ?? null,
      })
      if (story) {
        const representative = roles.get(storyRepresentativeSeq)!
        roles.set(storyRepresentativeSeq, {
          ...representative,
          // 只补折叠入口关系，不把未参与生成的重复报道计入综述材料或引用。
          relatedEntryIds: [...new Set([...representative.relatedEntryIds, hideInput.itemId])],
        })
      } else {
        keeperMergedIds.set(keepSeq, [...(keeperMergedIds.get(keepSeq) ?? []), hideInput.itemId])
      }
    }
    for (const [keepSeq, relatedEntryIds] of keeperMergedIds) {
      const keepInput = inputBySeq.get(keepSeq)
      if (!keepInput) continue
      roles.set(keepSeq, {
        itemId: keepInput.itemId,
        inputSeq: keepSeq,
        kind: "keeper",
        reason: null,
        relatedEntryIds: [...new Set(relatedEntryIds)],
        storyId: null,
        storyTitle: null,
      })
    }

    // 手动恢复最后统一覆盖：restore 覆盖既要豁免隐藏，也要豁免并入（综述成员、同内容转载、
    // 语义去重）。放在这里而不是循环开头，是因为「并入」集合在 Story 与去重两段之后才完整。
    const restoredSeqs = new Set<number>()
    for (const input of inputs) {
      const override = overrides.get(input.seq)
      if (override?.mode !== "restore") continue
      if (!publishedBySeq.get(input.seq)) continue
      // 可见综述代表保留阅读入口；恢复标识只替换独立报道的隐藏或空角色。
      if (roles.get(input.seq)?.kind === "story") continue
      // 有效人工覆盖本身就是标识依据；去重已排除恢复项，不能再依赖残留的 merged 角色。
      roles.set(input.seq, {
        itemId: input.itemId,
        inputSeq: input.seq,
        kind: "restored",
        reason: null,
        relatedEntryIds: [],
        storyId: null,
        storyTitle: null,
      })
      restoredSeqs.add(input.seq)
    }
    // 恢复后条目不再算作被并入，保留方（综述代表 / 语义去重保留条）的来源计数要同步扣掉它；
    // 综述成员被逐条恢复完时，代表条目退回普通条目，不留一个「综述 · 1」的空壳角标。
    if (restoredSeqs.size > 0) {
      const restoredItemIds = new Set([...restoredSeqs].map((seq) => inputBySeq.get(seq)!.itemId))
      for (const [seq, role] of [...roles]) {
        if (role.kind !== "story" && role.kind !== "keeper") continue
        const relatedEntryIds = role.relatedEntryIds.filter(
          (entryId) => !restoredItemIds.has(entryId),
        )
        if (relatedEntryIds.length === role.relatedEntryIds.length) continue
        // 综述成员被逐条恢复完时，代表条目退回普通条目，不留一个「综述 · 1」的空壳角标。
        if (relatedEntryIds.length === 0 && role.kind === "story") roles.delete(seq)
        else roles.set(seq, { ...role, relatedEntryIds })
      }
    }

    return [...roles.values()]
      .map((role) => ({
        ...role,
        ...(role.kind === "keeper"
          ? {
              relatedEntryPreviews: role.relatedEntryIds.slice(0, 5).flatMap((itemId) => {
                const input = inputByItem.get(itemId)
                return input
                  ? [
                      {
                        itemId,
                        title: input.body.title || null,
                        sourceTitle: sourceTitles.get(input.sourceKey) ?? null,
                        publishedAt: input.body.publishedAt ?? null,
                        url: input.body.url ?? null,
                      },
                    ]
                  : []
              }),
            }
          : {}),
        materialCount: role.storyId
          ? new Set(
              (this.stories.currentSnapshot(role.storyId)?.members ?? []).flatMap((member) => {
                const input = inputBySeq.get(member.inputSeq)
                return input ? [contentIdentity(input.body)] : []
              }),
            ).size
          : role.relatedEntryIds.length + 1,
      }))
      .sort((left, right) => left.inputSeq - right.inputSeq)
  }

  // 全量角色重建保留原文身份，但完整分析仅缓存最近 32 篇，避免收尾阶段再次耗尽内存。
  private publishedLookup(inputSeqs?: readonly number[]) {
    const seqs = this.processingState.publishedPointers(inputSeqs).map((item) => item.seq)
    const available = new Set(seqs)
    const cache = new Map<number, PublishedDecision | undefined>()
    const get = (seq: number) => {
      if (!available.has(seq)) return undefined
      if (!cache.has(seq)) {
        if (cache.size >= 32) cache.delete(cache.keys().next().value!)
        cache.set(seq, this.processingState.published([seq])[0])
      }
      return cache.get(seq)
    }
    return { get }
  }

  /** 去重与角色复用同一可读 Story 资格，失效、待修复或不可读版本不占用原文。 */
  representedInputSeqs(): ReadonlySet<number> {
    if (!this.ownerId()) return new Set()
    return new Set(
      this.stories.list().flatMap((listed) => {
        const link = this.stories.resolveLink(listed.id)
        if (link.kind !== "current") return []
        // 只在本篇综述成员内核验发布状态，不为角色判定常驻全库完整分析正文。
        const decisions = new Map(
          this.processingState
            .published(link.revision.members.map((member) => member.inputSeq))
            .map((item) => [item.input.seq, item]),
        )
        if (!this.revisionAvailable(link.revision, decisions)) return []
        return link.revision.members
          .filter((member) =>
            storyRepresentsWholeEntry(decisions.get(member.inputSeq), link.revision),
          )
          .map((member) => member.inputSeq)
      }),
    )
  }

  // 读时核对最新规则的动态适用性和人工恢复；仅静态指纹不足以证明当前上下文仍命中。
  private currentDedupeMerges(
    inputs?: readonly ProcessingInput[],
    decisions?: PublishedDecisionLookup,
  ) {
    const config = this.automation.effective().config
    if (!config) return []
    const actions = activeDedupeActions(config)
    if (!actions.length) return []
    const inputSeqs = inputs?.map((input) => input.seq)
    const published = decisions ?? this.publishedLookup(inputSeqs)
    const overrides = new Map(
      this.processingState.overrides(inputSeqs).map((item) => [item.inputSeq, item.mode]),
    )
    const applicable = (seq: number, action: (typeof actions)[number]) => {
      const item = published.get(seq)
      return Boolean(
        item &&
        this.sourceAvailable(item.input.sourceKey) &&
        item.decision.status === "keep" &&
        item.decision.policy.standalone === "auto" &&
        (overrides.get(seq) ?? "automatic") === "automatic" &&
        matchConditions(action.when, item.decision.context).state === "match" &&
        matchConditions(action.scope, item.decision.context).state === "match",
      )
    }
    // 已读参考没有单篇发布结果；只复用存储已验证的包含关系，并按实时缓存重新核对资格。
    // 24 小时限制只控制新比较，已保存关系不会因为参考自然变旧而反复出现。
    const applicableReference = (input: ProcessingInput, action: (typeof actions)[number]) => {
      if (!this.contextStore || !this.sourceAvailable(input.sourceKey)) return false
      if ((overrides.get(input.seq) ?? "automatic") !== "automatic") return false
      if (this.processingState.material(input) !== "complete") return false
      if (this.stories.isMaterialWithdrawn(input.seq)) return false
      const row = this.db
        .prepare("SELECT body FROM entries WHERE source_key=? AND id=?")
        .get(input.sourceKey, input.itemId)
      const entry = row ? (JSON.parse(String(row.body)) as SourceEntry) : null
      if (entry?.read !== true || !entry.title) return false
      if (contentIdentity(entry) !== contentIdentity(input.body)) return false
      if (!dedupeContentEvidence(entry.content).contentComplete) return false
      const text = sourceText(entry.content ?? "")
      if (!text) return false
      const decision = published.get(input.seq)?.decision
      if (decision && (decision.status !== "keep" || decision.policy.standalone !== "auto"))
        return false
      const context = {
        ...processingRuleInput(this.contextStore, input.sourceKey, entry, text, true),
        read: false,
      }
      const instructions = compileInstructions(config, context)
      return (
        !instructions.blocksFinalPresentation &&
        (!instructions.policy.standalone || instructions.policy.standalone === "auto") &&
        matchConditions(action.when, context).state === "match" &&
        matchConditions(action.scope, context).state === "match"
      )
    }
    return actions.flatMap((action) =>
      this.dedupe
        .merges(new Set([action.fingerprint]), inputs)
        .filter(
          (merge) =>
            (merge.keepReference
              ? applicableReference(merge.keep, action)
              : applicable(merge.keep.seq, action)) && applicable(merge.hide.seq, action),
        ),
    )
  }

  private requireOwner(): string {
    const ownerId = this.ownerId()
    if (!ownerId) throw new ProcessingReadingError("owner_required")
    return ownerId
  }

  /**
   * 条目级隐藏判定。快照成员与时间线角色共用，避免两处口径漂移。
   * `always` 是显式例外，优先级高于决定与覆盖；`restore` 豁免隐藏（并入的豁免在 `roles()`
   * 与 `refresh()` 里单独处理，因为并入集合要到 Story 与去重两段跑完才完整）。
   */
  private entryHidden(
    override: { mode: string } | undefined,
    decision: { status: string; policy: PresentationPolicy } | undefined,
  ): boolean {
    return (
      override?.mode === "hide" ||
      (override?.mode !== "restore" &&
        decision?.policy.standalone !== "always" &&
        (decision?.policy.standalone === "never" || decision?.status === "hide"))
    )
  }

  private snapshotById(snapshotId: string): ReadingSnapshot {
    if (!isUuid(snapshotId)) throw new ProcessingReadingError("invalid_snapshot")
    const row = this.db
      .prepare("SELECT * FROM processing_reading_snapshots WHERE id=? AND owner_id=?")
      .get(snapshotId, this.requireOwner())
    if (!row) throw new ProcessingReadingError("snapshot_not_found")
    return this.snapshotFromRow(row as SnapshotRow)
  }

  private snapshotFromRow(row: SnapshotRow): ReadingSnapshot {
    const maxSeq = Number(row.max_seq)
    const scope = this.scopeCondition()
    const latestMaxSeq = Number(
      this.db
        .prepare(
          `SELECT COALESCE(MAX(inputs.seq),0) AS seq FROM processing_inputs inputs WHERE inputs.current=1 AND ${scope.sql}`,
        )
        .get(...scope.params)?.seq ?? 0,
    )
    return {
      id: String(row.id),
      cutoffAt: String(row.cutoff_at),
      maxSeq,
      createdAt: String(row.created_at),
      latestAvailable:
        latestMaxSeq > maxSeq ||
        this.hasNewerPublishedResult(String(row.id)) ||
        this.hasNewerStory(String(row.id)),
    }
  }

  private hasNewerPublishedResult(snapshotId: string): boolean {
    const scope = this.scopeCondition()
    // 只比较有效发布指针；schema表达式索引避免为了版本检查重读完整决定JSON。
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM processing_inputs inputs
      JOIN entry_decisions decisions INDEXED BY entry_decision_schema_reader ON inputs.decision_id=decisions.id
        AND decisions.generation=inputs.generation AND decisions.release_version=inputs.release_version
      LEFT JOIN processing_reading_snapshot_members captured ON captured.snapshot_id=? AND captured.kind='entry'
        AND captured.input_seq=inputs.seq AND captured.decision_id=inputs.decision_id
      WHERE inputs.current=1 AND inputs.status='succeeded' AND json_extract(decisions.body,'$.schemaVersion') IN (1,2)
        AND ${scope.sql} AND captured.decision_id IS NULL LIMIT 1`,
        )
        .get(snapshotId, ...scope.params),
    )
  }

  private hasNewerStory(snapshotId: string): boolean {
    const revisions = new Map(
      this.db
        .prepare(
          "SELECT story_id,story_revision FROM processing_reading_snapshot_members WHERE snapshot_id=? AND kind='story'",
        )
        .all(snapshotId)
        .map((row) => [String(row.story_id), Number(row.story_revision)]),
    )
    // 先排除版本未变的 Story；新版本资格只核验轻量发布指针，不读取成员分析正文。
    return this.stories.list().some((story) => {
      const captured = revisions.get(story.id)
      if (captured !== undefined && story.currentRevision <= captured) return false
      const link = this.stories.resolveLink(story.id)
      if (link.kind !== "current") return false
      const seqs = link.revision.members.map((member) => member.inputSeq)
      const pointers = this.pagePointerLookup(seqs)
      const inputs = new Map(
        this.readingInputs(undefined, undefined, seqs).map((input) => [input.seq, input]),
      )
      return link.revision.members.every((member) => {
        const input = inputs.get(member.inputSeq)
        return (
          pointers.get(member.inputSeq)?.decisionId === member.decisionId &&
          input !== undefined &&
          this.sourceAvailable(input.sourceKey) &&
          this.inputInScope(input)
        )
      })
    })
  }

  private scopeCondition() {
    const scope = this.processingScope?.()
    return scope
      ? {
          sql: "inputs.source_key IN (SELECT value FROM json_each(?)) AND julianday(json_extract(inputs.body,'$.publishedAt'))>=julianday(?)",
          params: [JSON.stringify(scope.sourceKeys), scope.historySince],
        }
      : { sql: "1", params: [] }
  }

  private inputsInScope() {
    const scope = this.processingScope?.()
    return this.readingInputs(scope?.sourceKeys, scope?.historySince)
  }

  // 阅读冻结需要身份、时间和读态，不需要全部原文；范围条件在SQL中先过滤。
  private readingInputs(
    sourceKeys?: readonly string[],
    since?: string,
    inputSeqs?: readonly number[],
    completedOnly = false,
  ): ReadingInput[] {
    return this.db
      .prepare(
        `SELECT seq,source_key,item_id,content_version,received_at,release_version,generation,status,current,
      json_extract(body,'$.title') AS title,json_extract(body,'$.url') AS url,
      json_extract(body,'$.publishedAt') AS published_at,json_extract(body,'$.updatedAt') AS updated_at,
      json_extract(body,'$.read') AS read,json_extract(body,'$.collected') AS collected,
      json_extract(body,'$.feedId') AS feed_id,json_extract(body,'$.feedKind') AS feed_kind
      FROM processing_inputs ${inputSeqs ? "NOT INDEXED" : ""} WHERE current=1
      ${completedOnly ? "AND status='succeeded'" : ""}
      ${sourceKeys ? "AND source_key IN (SELECT value FROM json_each(?))" : ""}
      ${since ? "AND julianday(json_extract(body,'$.publishedAt')) >= julianday(?)" : ""}
      ${inputSeqs ? "AND seq IN (SELECT value FROM json_each(?))" : ""} ORDER BY seq`,
      )
      .all(
        ...(sourceKeys ? [JSON.stringify(sourceKeys)] : []),
        ...(since ? [since] : []),
        ...(inputSeqs ? [JSON.stringify(inputSeqs)] : []),
      )
      .map((row) => ({
        seq: Number(row.seq),
        sourceKey: String(row.source_key),
        itemId: String(row.item_id),
        contentVersion: String(row.content_version),
        receivedAt: String(row.received_at),
        releaseVersion: row.release_version === null ? null : Number(row.release_version),
        generation: Number(row.generation),
        status: String(row.status),
        current: Boolean(row.current),
        body: {
          id: String(row.item_id),
          sourceKey: String(row.source_key),
          title: String(row.title ?? ""),
          url: row.url == null ? null : String(row.url),
          publishedAt: String(row.published_at),
          read: row.read == null ? null : Boolean(row.read),
          collected: row.collected == null ? null : Boolean(row.collected),
          ...(row.updated_at == null ? {} : { updatedAt: String(row.updated_at) }),
          ...(row.feed_id == null ? {} : { feedId: String(row.feed_id) }),
          ...(row.feed_kind == null
            ? {}
            : { feedKind: String(row.feed_kind) as SourceEntry["feedKind"] }),
        },
      }))
  }

  private inputInScope(input: { sourceKey: string; body: { publishedAt: string } }) {
    const scope = this.processingScope?.()
    if (!scope) return true
    return (
      scope.sourceKeys.includes(input.sourceKey) &&
      Date.parse(input.body.publishedAt) >= Date.parse(scope.historySince)
    )
  }

  private currentStories(decisions: PublishedDecisionLookup) {
    return this.stories.list().flatMap((listed) => {
      const link = this.stories.resolveLink(listed.id)
      if (link.kind !== "current" || !this.revisionAvailable(link.revision, decisions)) return []
      return [{ story: link.story, revision: link.revision }]
    })
  }

  private revisionAvailable(
    revision: StoryRevision,
    decisions: {
      get: (seq: number) => { decisionId: string; input: { sourceKey: string } } | undefined
    },
  ) {
    return revision.members.every((member) => {
      const decision = decisions.get(member.inputSeq)
      return (
        decision?.decisionId === member.decisionId && this.sourceAvailable(decision.input.sourceKey)
      )
    })
  }

  private sourceAvailable(sourceKey: string) {
    if (sourceKey.startsWith("x/search/"))
      return Boolean(
        this.db
          .prepare("SELECT 1 FROM x_saved_queries WHERE id=? AND owner_id=?")
          .get(sourceKey.slice("x/search/".length), this.requireOwner()),
      )
    return Boolean(this.db.prepare("SELECT 1 FROM sources WHERE key=? AND active=1").get(sourceKey))
  }

  private viewWhere(view: ReadingView): string {
    switch (view) {
      case "smart":
        // 智能主列表统一保留已完成的独立项与 Story；待处理和失败通过独立视图查看。
        return "kind='story' OR (kind='entry' AND hidden=0 AND represented=0 AND decision_id IS NOT NULL)"
      case "standalone":
        return "kind='entry' AND hidden=0 AND represented=0"
      case "hidden":
        return "kind='entry' AND hidden=1"
      case "pending":
        // 已读跳过与「还没轮到」是两件事：前者永远不会再消耗额度，混在一起会让用户
        // 误以为队列还在增长。
        return "kind='entry' AND decision_id IS NULL AND COALESCE(entry_status,'') NOT IN ('failed','skipped')"
      case "skipped":
        return "kind='entry' AND entry_status='skipped'"
      case "failed":
        return "kind='entry' AND decision_id IS NULL AND entry_status='failed'"
      case "stories":
        return "kind='story'"
      case "all":
        return "1=1"
    }
  }

  private memberFromRow(row: SnapshotRow): SnapshotMember {
    return {
      snapshotId: String(row.snapshot_id),
      ordinal: Number(row.ordinal),
      kind: String(row.kind) as "entry" | "story",
      inputSeq: row.input_seq === null ? null : Number(row.input_seq),
      decisionId: row.decision_id === null ? null : String(row.decision_id),
      releaseVersion: row.release_version === null ? null : Number(row.release_version),
      storyId: row.story_id === null ? null : String(row.story_id),
      storyRevision: row.story_revision === null ? null : Number(row.story_revision),
      entryStatus: row.entry_status === null ? null : String(row.entry_status),
      hidden: Boolean(row.hidden),
      represented: Boolean(row.represented),
    }
  }

  // Story分页只核验发布指针和来源，不要求载入成员分析正文。
  private pagePointerLookup(inputSeqs: readonly number[]) {
    return new Map(
      this.db
        .prepare(
          `SELECT inputs.seq,inputs.source_key,decisions.id FROM processing_inputs inputs
      JOIN entry_decisions decisions INDEXED BY entry_decision_schema_reader ON inputs.decision_id=decisions.id
        AND decisions.generation=inputs.generation AND decisions.release_version=inputs.release_version
      WHERE inputs.current=1 AND inputs.status='succeeded' AND inputs.seq IN (SELECT value FROM json_each(?))
        AND json_extract(decisions.body,'$.schemaVersion') IN (1,2)`,
        )
        .all(JSON.stringify(inputSeqs))
        .map((row) => [
          Number(row.seq),
          { decisionId: String(row.id), input: { sourceKey: String(row.source_key) } },
        ]),
    )
  }

  private readMember(
    member: SnapshotMember,
    snapshot: ReadingSnapshot,
    pageInputs: Map<number, ReadingInput>,
    pageEntries: Map<number, ReadingPublishedEntry>,
    pointers: ReturnType<ProcessingReadingStore["pagePointerLookup"]>,
  ): ReadingSnapshotItem {
    const audit: ReadingSnapshotAudit = {
      cutoffAt: snapshot.cutoffAt,
      maxSeq: snapshot.maxSeq,
      appliedRelease: member.releaseVersion,
      currentDecisionId: member.decisionId,
      storyRevision: member.storyRevision,
    }
    if (member.kind === "entry") {
      const current = pageInputs.get(member.inputSeq!)
      if (!current || !this.sourceAvailable(current.sourceKey))
        return {
          kind: "entry",
          state: "repairing",
          ordinal: member.ordinal,
          inputSeq: member.inputSeq,
          storyId: null,
          audit,
        }
      // 未完成、失败或没有可验证决定的输入在快照中保持占位，不以晚到结果改写顺序。
      if (!member.decisionId)
        return {
          kind: "entry",
          state: "pending",
          ordinal: member.ordinal,
          inputSeq: current.seq,
          sourceKey: current.sourceKey,
          itemId: current.itemId,
          title: current.body.title,
          url: current.body.url,
          read: current.body.read,
          receivedAt: current.receivedAt,
          status: member.entryStatus ?? "pending",
          decision: null,
          audit,
        }
      const published = pageEntries.get(member.inputSeq!)
      if (
        !published ||
        published.decisionId !== member.decisionId ||
        !this.sourceAvailable(published.input.sourceKey)
      )
        return {
          kind: "entry",
          state: "repairing",
          ordinal: member.ordinal,
          inputSeq: member.inputSeq,
          storyId: null,
          audit,
        }
      return this.entryView(member.ordinal, published, audit)
    }
    const story = member.storyId ? this.stories.story(member.storyId) : null
    const revision =
      member.storyId && member.storyRevision
        ? this.stories.revision(member.storyId, member.storyRevision)
        : null
    const decisions = pointers
    if (
      !story ||
      story.status !== "active" ||
      !revision ||
      !this.revisionAvailable(revision, decisions)
    )
      return {
        kind: "story",
        state: "repairing",
        ordinal: member.ordinal,
        inputSeq: null,
        storyId: member.storyId,
        audit,
      }
    return {
      kind: "story",
      state: "ready",
      ordinal: member.ordinal,
      story,
      revision: revision.revision,
      title: revision.title,
      body: revision.body,
      audit,
    }
  }

  private entryView(
    ordinal: number,
    published: ReadingPublishedEntry,
    audit: ReadingSnapshotAudit,
  ): ReadingEntry {
    const { input, decisionId, decision } = published
    return {
      kind: "entry",
      state: "ready",
      ordinal,
      inputSeq: input.seq,
      sourceKey: input.sourceKey,
      itemId: input.itemId,
      title: input.body.title,
      url: input.body.url,
      read: input.body.read,
      receivedAt: input.receivedAt,
      decision: {
        id: decisionId,
        status: decision.status,
        title: decision.title,
        summary: decision.summary,
        reason: decision.reason,
        labels: decision.labels,
        policy: decision.policy,
      },
      audit,
    }
  }
}

// 分事件事实贡献不等于全篇被覆盖；周报、分析和教程仍在原来的独立阅读流保留。
function storyRepresentsWholeEntry(
  published: PublishedDecision | undefined,
  revision?: StoryRevision,
) {
  if (!published || published.decision.policy.standalone === "always") return false
  const semantic = published.decision.semantic
  const mentions = semantic?.eventMentions
  const member = revision?.members.find(
    (item) => item.inputSeq === published.input.seq && item.decisionId === published.decisionId,
  )
  // 已校验的主题全篇覆盖允许分析/教程只显示一篇综述；缺事实或未读媒体仍保留原文。
  if (
    member?.wholeEntryCoverage &&
    completeStoryMaterial({ body: published.input.body, decision: published.decision })
  ) {
    const covered = new Set(
      member.wholeEntryCoverage
        .filter(
          (coverage) =>
            coverage.storyFactIds.length > 0 &&
            coverage.storyFactIds.every((id) => revision!.facts.some((fact) => fact.id === id)),
        )
        .map((coverage) => coverage.factIndex),
    )
    return (
      published.decision.facts.length > 0 &&
      published.decision.facts.every((_, index) => covered.has(index))
    )
  }
  if (
    member?.announcementCoverage &&
    member.eventMentionIndex !== undefined &&
    isJointAnnouncement(
      semantic ?? {},
      sourceText(published.input.body.content ?? ""),
      member.eventMentionIndex,
    )
  ) {
    const covered = new Set(
      member.announcementCoverage
        .filter(
          (coverage) =>
            coverage.storyFactIds.length > 0 &&
            coverage.storyFactIds.every((id) => revision!.facts.some((fact) => fact.id === id)),
        )
        .map((coverage) => coverage.factIndex),
    )
    return (
      published.decision.facts.length > 0 &&
      published.decision.facts.every((_, index) => covered.has(index))
    )
  }
  if (
    (mentions?.length ?? 0) > 1 ||
    mentions?.some(
      (mention) =>
        !mention.isPrimary || mention.role !== "reports" || mention.identity.kind !== "event",
    )
  )
    return false
  return !semantic?.event || semantic.event.kind === "event"
}

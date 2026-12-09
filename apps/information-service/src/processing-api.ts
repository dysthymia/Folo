import { isDeepStrictEqual } from "node:util"

import type {
  EntryAttention,
  EntryProcessingSignals,
  RuleSet,
  SemanticEntity,
  SemanticTagId,
  TagAssessment,
  XDimMatch,
} from "@follow/information-core"
import {
  compileInstructions,
  ruleRequiresSemantics,
  ruleUsesAI,
  scheduleScopeSchema,
} from "@follow/information-core"
import { z } from "zod"

import { AutomationError } from "./automation-store"
import { contentTagRequestSchema } from "./content-tags"
import type { SourceEntry } from "./folo"
import type { GeneratedFeedQuery } from "./generated-feeds"
import { generatedFeedQuerySchema } from "./generated-feeds"
import type { ProcessingAttentionDecision } from "./processing-attention"
import { mergeAttention, processingAttention } from "./processing-attention"
import { processingRuleInput } from "./processing-context"
import type { ProcessingDecision } from "./processing-decision"
import { processingDuplicateGroup } from "./processing-duplicates"
import { cachedProcessingEntryResults } from "./processing-entry-result-cache"
import { processingEventApi } from "./processing-event-api"
import { processingFeedbackApi } from "./processing-feedback-api"
import { processListLoaded } from "./processing-list-load"
import type {
  ProcessingEntryRole,
  ReadingSnapshot,
  ReadingSnapshotCounts,
  ReadingSnapshotPage,
  ResearchPack,
  StoryDigest,
} from "./processing-reading-store"
import { legacyRuleUpgradePreview } from "./processing-rule-upgrade"
import type {
  ProcessingScheduleInput,
  ProcessingScheduleReadingStatus,
  ProcessingTriggerStatus,
} from "./processing-schedule"
import { processingSemanticApi } from "./processing-semantic-api"
import { researchApi } from "./research-api"
import { sourceText } from "./service"
import type { Store } from "./store"
import { StoryCorrectionService } from "./story-corrections"
import type { Story, StoryLink } from "./story-store"
import { WebAuthError } from "./web-auth"

const revision = z.number().int().nonnegative()
const positiveInteger = z.number().int().positive()
const storyStateChangeSchema = z
  .object({
    read: z.boolean().optional(),
    collected: z.boolean().optional(),
    revision: positiveInteger.optional(),
  })
  .strict()
const storyStateBatchSchema = z
  .object({
    expectedOwnerId: z.string().min(1).max(300),
    changes: z
      .array(
        storyStateChangeSchema
          .extend({
            storyId: z.string().min(1).max(300),
          })
          .refine((change) => change.read !== undefined || change.collected !== undefined),
      )
      .min(1)
      .max(20),
  })
  .strict()
const scheduleConfig = z
  .object({
    scope: scheduleScopeSchema.optional(),
    sourceKeys: z.array(z.string().min(1).max(300)).max(10000),
    historySince: z.iso.datetime({ offset: true }),
    timeZone: z.string().min(1).max(100),
    enabled: z.boolean(),
    runOnListLoad: z.boolean().optional(),
    // 新内容自动分析与阅读时按需分类分开，旧请求继续兼容。
    classification: z
      .object({
        mode: z.enum(["new_content", "list_loaded"]),
        enabledAt: z.iso.datetime({ offset: true }),
      })
      .strict()
      .optional(),
    times: z
      .array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u))
      .min(1)
      .max(10)
      .optional(),
    pollIntervalMinutes: z.number().int().min(5).max(1440).nullable().optional(),
    readyBy: z
      .object({ leadMinutes: z.number().int().min(1).max(720) })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()

export type ProcessingEntryDecisionView = Pick<
  ProcessingDecision,
  "status" | "title" | "summary" | "reason" | "labels" | "policy"
> & { id: string; pendingPolicyFields?: ProcessingDecision["pendingPolicyFields"] }
export type ProcessingEntryMetadataView = {
  sourceSyncedAt: string | null
  listMembershipVersion: number
}
export type ProcessingEntryOverrideView = {
  inputSeq: number
  mode: "restore" | "hide" | "automatic"
  revision: number
}
export type ProcessingEntryListItem = EntryProcessingSignals & {
  seq: number
  sourceKey: string
  itemId: string
  title: string
  url: string | null
  read: boolean | null
  receivedAt: string
  status: string
  decision: ProcessingEntryDecisionView | null
  reviewNeeded: boolean
  issueCount: number
  override: ProcessingEntryOverrideView
  metadata: ProcessingEntryMetadataView
}
export type ProcessingEntryListResponse = { entries: ProcessingEntryListItem[] }
export type ProcessingEntryRolesResponse = { roles: ProcessingEntryRole[] }
export type ProcessingEntryResultsResponse = {
  version?: string
  processed: Array<{
    itemId: string
    sourceKey: string
    sourceId: string | null
  }>
  results: Array<{
    itemId: string
    sourceKey: string
    sourceId: string | null
    inputSeq: number
    decisionId: string
    contentVersion: string
    releaseVersion: number
    semanticTags?: SemanticTagId[]
    semanticAssessments?: TagAssessment[]
    semanticEntities?: SemanticEntity[]
    xDimMatches?: XDimMatch[]
    xDimBodyHash?: string
    xDimOnly?: true
    attention?: EntryAttention
    pendingPolicyFields?: ProcessingDecision["pendingPolicyFields"]
    materialCoverage?: "complete" | "partial"
    semanticAssessmentCoverage?: "complete" | "partial"
    contribution?: EntryProcessingSignals["contribution"]
  }>
}
export type ProcessingEntryDetailResponse = {
  // 详情页可读取原文和完整决策，供证据追溯；列表只能读取摘要级决策字段。
  entry: Omit<ProcessingEntryListItem, "decision"> & {
    input: SourceEntry
    contentVersion: string
    decisionId: string | null
    decision: ProcessingDecision | null
  }
}
export type StoriesListResponse = {
  stories: Array<{
    story: Story
    title: string | null
    readStatus: { readSubstantiveRevision: number; unread: boolean }
  }>
}
export type StoryLinkResponse = StoryLink
export type ReadingCurrentProcessingStatus = {
  runStatus: ProcessingTriggerStatus | null
  sourceTotal: number
  incompleteSources: number | null
  sourceStatusAt: string | null
}
export type ReadingSnapshotResponse = {
  snapshot: ReadingSnapshot
  counts: ReadingSnapshotCounts
  processing: ReadingCurrentProcessingStatus
  schedule: ProcessingScheduleReadingStatus
}
export type ReadingSnapshotPageResponse = ReadingSnapshotPage
export type ResearchPackResponse = ResearchPack
export type StoryDigestResponse = StoryDigest & { attention?: EntryAttention }

function owner(store: Store): string {
  if (!store.ownerId) throw new AutomationError("owner_required")
  return store.ownerId
}

function readingSnapshotResponse(store: Store, snapshot: ReadingSnapshot): ReadingSnapshotResponse {
  const schedule = store.schedule.readingStatus()
  const triggers = store.schedule
    .triggers()
    .filter((trigger) => trigger.configRevision === schedule.revision)
  const currentRun = triggers.at(-1) ?? null
  const reports = new Map(
    store.processingState.reports().map((item) => [item.triggerId, item.report]),
  )
  const reportedTrigger = [...triggers].reverse().find((trigger) => reports.has(trigger.id)) ?? null
  const report = reportedTrigger ? reports.get(reportedTrigger.id) : null
  const reportRecord = report !== null && typeof report === "object" ? report : null
  const reportedSources =
    reportRecord && "sources" in reportRecord && Array.isArray(reportRecord.sources)
      ? reportRecord.sources
      : null
  const sourceCoverage = reportedSources
    ? new Map(
        reportedSources.flatMap((source) => {
          if (
            source === null ||
            typeof source !== "object" ||
            !("sourceKey" in source) ||
            typeof source.sourceKey !== "string" ||
            !("coverage" in source) ||
            typeof source.coverage !== "string"
          )
            return []
          return [[source.sourceKey, source.coverage] as const]
        }),
      )
    : null
  const finishedAt =
    reportRecord &&
    "finishedAt" in reportRecord &&
    typeof reportRecord.finishedAt === "string" &&
    Number.isFinite(Date.parse(reportRecord.finishedAt))
      ? new Date(reportRecord.finishedAt).toISOString()
      : null
  const sourceKeys = store.schedule.snapshot().config?.sourceKeys ?? []
  return {
    snapshot,
    counts: store.reading.counts(snapshot.id),
    processing: {
      runStatus: currentRun?.status ?? null,
      sourceTotal: sourceKeys.length,
      incompleteSources: sourceCoverage
        ? sourceKeys.filter(
            (sourceKey) =>
              !["end", "history_boundary"].includes(sourceCoverage.get(sourceKey) ?? ""),
          ).length
        : null,
      sourceStatusAt: finishedAt,
    },
    schedule,
  }
}

// 私人关注按当前生效配置投影，与执行时冻结的客观决定分开；草稿不会提前生效。
function currentAttentionConfig(store: Store): RuleSet | null {
  const latest = store.automation.releases()[0]
  return latest ? store.automation.release(latest.version) : null
}
function decisionSignals(
  decision: ProcessingAttentionDecision & Pick<ProcessingDecision, "pendingPolicyFields">,
  config: RuleSet | null,
  assessments?: readonly TagAssessment[],
  entities?: readonly SemanticEntity[],
): EntryProcessingSignals {
  return {
    attention: processingAttention({
      config,
      decision,
      assessments: assessments ?? [],
      entities: entities ?? [],
    }),
    ...(decision.pendingPolicyFields ? { pendingPolicyFields: decision.pendingPolicyFields } : {}),
    ...(decision.semanticProfile?.materialCoverage
      ? { materialCoverage: decision.semanticProfile.materialCoverage }
      : {}),
    ...(decision.semanticProfile?.semanticAssessmentCoverage
      ? { semanticAssessmentCoverage: decision.semanticProfile.semanticAssessmentCoverage }
      : {}),
    ...(decision.semanticProfile?.substantiveContribution
      ? { contribution: decision.semanticProfile.substantiveContribution }
      : {}),
  }
}
export function storyAttention(store: Store, storyId: string, revision?: number): EntryAttention {
  const snapshot =
    revision === undefined
      ? store.stories.currentSnapshot(storyId)
      : store.stories.revision(storyId, revision)
  const config = currentAttentionConfig(store)
  const published = new Map(
    store.processingState
      .published(snapshot?.members.map((member) => member.inputSeq) ?? [])
      .map((item) => [item.input.seq, item]),
  )
  const assessments = store.semantics.tagAssessmentsByInput(
    snapshot?.members.map((member) => member.inputSeq) ?? [],
  )
  const entities = store.semantics.presentEntitiesByInput(
    snapshot?.members.map((member) => member.inputSeq) ?? [],
  )
  return mergeAttention(
    snapshot?.members.flatMap((member) => {
      const item = published.get(member.inputSeq)
      return item?.decisionId === member.decisionId &&
        !store.stories.isMaterialWithdrawn(member.inputSeq)
        ? [
            processingAttention({
              config,
              decision: item.decision,
              assessments: assessments.get(member.inputSeq) ?? [],
              entities: entities.get(member.inputSeq) ?? [],
            }),
          ]
        : []
    }) ?? [],
  )
}
export function generatedPageWithAttention(store: Store, query: GeneratedFeedQuery) {
  const page = store.reading.generatedPage(query)
  const snapshots = new Map(
    page.items.flatMap((item) =>
      // 汇总直接展示原文条目，没有旧综述的决定序号。
      item.kind === "story" && !item.storyId.startsWith("ctr_")
        ? [[item.storyId, store.stories.revision(item.storyId, item.revision)] as const]
        : [],
    ),
  )
  // 普通原文页或空 Story 页没有关注度成员，不应为每次轮询扫描全部语义索引。
  if (snapshots.size === 0) return page
  const seqs = [
    ...new Set(
      [...snapshots.values()].flatMap(
        (snapshot) => snapshot?.members.map((member) => member.inputSeq) ?? [],
      ),
    ),
  ]
  const config = currentAttentionConfig(store)
  const assessments = store.semantics.tagAssessmentsByInput(seqs)
  const entities = store.semantics.presentEntitiesByInput(seqs)
  // 整页只读一批成员，避免每个Story重复扫描全部决定和客观判断。
  const index = new Map(store.processingState.published(seqs).map((item) => [item.input.seq, item]))
  return {
    ...page,
    items: page.items.map((item) => {
      if (item.kind !== "story" || !snapshots.has(item.storyId)) return item
      const snapshot = snapshots.get(item.storyId)
      return {
        ...item,
        attention: mergeAttention(
          snapshot?.members.flatMap((member) => {
            const source = index.get(member.inputSeq)
            return source?.decisionId === member.decisionId &&
              !store.stories.isMaterialWithdrawn(member.inputSeq)
              ? [
                  processingAttention({
                    config,
                    decision: source.decision,
                    assessments: assessments.get(member.inputSeq) ?? [],
                    entities: entities.get(member.inputSeq) ?? [],
                  }),
                ]
              : []
          }) ?? [],
        ),
      }
    }),
  }
}

function entryView(store: Store, inputSeqs?: readonly number[]): ProcessingEntryListItem[] {
  const attentionConfig = currentAttentionConfig(store)
  const semanticAssessments = store.semantics.tagAssessmentsByInput(inputSeqs)
  const semanticEntities = store.semantics.presentEntitiesByInput(inputSeqs)
  const pointers = store.processingState.publishedPointers(inputSeqs)
  const publishedSeqs = new Set(pointers.map((item) => item.seq))
  const overrides = new Map(
    store.processingState.overrides(inputSeqs).map((override) => [override.inputSeq, override]),
  )
  const unsupportedCitationCounts = new Map<string, number>()
  // 单条详情只查当前决定的反馈，避免解析整个账号的审阅历史。
  for (const feedback of store.feedback.list(
    inputSeqs ? pointers.map((item) => item.decisionId) : undefined,
  )) {
    if (
      feedback.kind !== "unsupported_citation" ||
      feedback.target.kind !== "entry" ||
      !feedback.target.decisionId
    )
      continue
    unsupportedCitationCounts.set(
      feedback.target.decisionId,
      (unsupportedCitationCounts.get(feedback.target.decisionId) ?? 0) + 1,
    )
  }
  const metadataBySource = new Map<string, ProcessingEntryMetadataView>()
  // 完整 current input 集合交给 UI 筛选，服务端不按处理状态或数量截断。
  return Array.from(store.automation.scanInputs(inputSeqs), (input) => {
    // 正文与完整分析逐条释放；返回列表只保留本来需要的展示字段。
    const result = publishedSeqs.has(input.seq)
      ? store.processingState.published([input.seq])[0]
      : undefined
    let metadata = metadataBySource.get(input.sourceKey)
    if (!metadata) {
      metadata = store.sourceSync.contextFor(input.sourceKey, input.body).metadata
      metadataBySource.set(input.sourceKey, metadata)
    }
    const issueCount = result ? (unsupportedCitationCounts.get(result.decisionId) ?? 0) : 0
    return {
      seq: input.seq,
      sourceKey: input.sourceKey,
      itemId: input.itemId,
      title: input.body.title,
      url: input.body.url,
      read: input.body.read,
      receivedAt: input.receivedAt,
      status: input.status,
      ...(result
        ? decisionSignals(
            result.decision,
            attentionConfig,
            semanticAssessments.get(input.seq),
            semanticEntities.get(input.seq),
          )
        : {}),
      decision: result
        ? {
            id: result.decisionId,
            status: result.decision.status,
            title: result.decision.title,
            summary: result.decision.summary,
            reason: result.decision.reason,
            labels: result.decision.labels,
            policy: result.decision.policy,
            pendingPolicyFields: result.decision.pendingPolicyFields,
          }
        : null,
      reviewNeeded: issueCount > 0,
      issueCount,
      override: overrides.get(input.seq) ?? { inputSeq: input.seq, mode: "automatic", revision: 0 },
      metadata,
    } satisfies ProcessingEntryListItem
  })
}

export function processingApi(
  store: Store,
  method: string,
  path: string,
  body: unknown,
  knownVersion?: string,
): object | undefined {
  if (path === "/processing/content-stories/publications" && method === "GET") {
    owner(store)
    const query = generatedFeedQuerySchema.parse(body ?? {})
    return knownVersion === undefined
      ? store.reading.contentStoryPublications(query)
      : store.reading.contentStoryPublicationUpdates(query, knownVersion)
  }
  const restoreContentSource =
    /^\/processing\/content-stories\/(cts_[a-f0-9]+)\/sources\/([^/]+)\/restore$/.exec(path)
  if (restoreContentSource && method === "POST") {
    owner(store)
    const input = z.object({ revision: positiveInteger }).strict().parse(body)
    if (
      !store.contentStoryPublications.restoreSource(
        restoreContentSource[1]!,
        decodeURIComponent(restoreContentSource[2]!),
        input.revision,
      )
    )
      throw new AutomationError("invalid_target")
    return { restored: true }
  }
  const contentStoryPath = /^\/processing\/content-stories\/(cts_[a-f0-9]+)$/.exec(path)
  if (contentStoryPath && method === "GET") {
    owner(store)
    const input = z.object({ revision: positiveInteger.optional() }).parse(body ?? {})
    const digest = store.contentStoryPublications.digest(contentStoryPath[1]!, input.revision)
    if (!digest) throw new AutomationError("invalid_target")
    return digest
  }
  const roundupPath = /^\/processing\/content-roundups\/(ctr_[a-f0-9]+)$/.exec(path)
  if (roundupPath && method === "GET") {
    owner(store)
    const input = z.object({ revision: positiveInteger.optional() }).parse(body ?? {})
    // 详情只读取当前规则可见的成员；打开汇总不会领取标签或撰文任务。
    const roundup = store.contentRoundups.detail(roundupPath[1]!, input.revision)
    if (!roundup) throw new AutomationError("invalid_target")
    return roundup
  }
  if (path === "/processing/content-dedupe/roles" && method === "GET") {
    owner(store)
    return knownVersion === undefined
      ? { roles: store.contentDedupe.roles() }
      : store.contentDedupe.roleUpdates(knownVersion)
  }
  const contentDuplicatePath =
    /^\/processing\/content-dedupe\/entries\/(\d+)\/(duplicates|restore)$/.exec(path)
  if (contentDuplicatePath) {
    owner(store)
    const seq = positiveInteger.parse(Number(contentDuplicatePath[1]))
    if (contentDuplicatePath[2] === "restore" && method === "POST") {
      const request = z
        .object({ expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) })
        .strict()
        .parse(body)
      return store.contentDedupe.restore(seq, request.expectedFingerprint)
    }
    if (contentDuplicatePath[2] === "duplicates" && (method === "GET" || method === "POST")) {
      // 查看与分页保持纯读；恢复单独鉴权，不能共用只读票据。
      const page = z
        .object({
          offset: revision.default(0),
          limit: positiveInteger.max(50).default(20),
          expectedFingerprint: z
            .string()
            .regex(/^[a-f0-9]{64}$/u)
            .optional(),
        })
        .strict()
        .parse(method === "POST" ? body : {})
      return store.contentDedupe.group(seq, page)
    }
  }
  if (path === "/processing/content-tags/query" && method === "POST") {
    owner(store)
    const request = contentTagRequestSchema.parse(body)
    // 材料来自当前登录浏览器；旧自动化暂停后来源清单可能过期，不为标签同步重启来源扫描。
    return { entries: store.contentTags.enqueue(request.entries) }
  }
  const events = processingEventApi(store, method, path, body)
  if (events !== undefined) return events
  const semantics = processingSemanticApi(store, method, path, body)
  if (semantics !== undefined) return semantics
  const feedback = processingFeedbackApi(store, method, path, body)
  if (feedback !== undefined) return feedback
  const research = researchApi(store, method, path, body)
  if (research !== undefined) return research
  if (path === "/processing/generated-feeds" && method === "GET")
    return store.reading.generatedFeeds()
  if (path === "/processing/generated-feed/stats" && method === "GET")
    return store.reading.generatedStats()
  if (path === "/processing/generated-feed/items" && (method === "POST" || method === "GET"))
    return generatedPageWithAttention(store, generatedFeedQuerySchema.parse(body ?? {}))
  const generatedEntryPath = /^\/processing\/generated-feed\/entries\/([^/]+)$/.exec(path)
  if (generatedEntryPath && method === "GET")
    return store.reading.generatedEntryState(decodeURIComponent(generatedEntryPath[1]!))
  if (path === "/processing/generated-feed/locate" && method === "POST") {
    const input = z
      .object({
        entryId: z.string().min(1).max(300).optional(),
        storyId: z.union([z.uuid(), z.string().regex(/^ct[sr]_[a-f0-9]+$/u)]).optional(),
        query: generatedFeedQuerySchema,
      })
      .strict()
      .refine((input) => Boolean(input.entryId) !== Boolean(input.storyId))
      .parse(body)
    return { target: store.reading.locateGenerated(input.query, input) }
  }
  if (path === "/processing/stories/reader-states" && method === "POST") {
    const input = storyStateBatchSchema.parse(body)
    if (owner(store) !== input.expectedOwnerId) throw new WebAuthError(403, "account_mismatch")
    // Preserve order and report each receipt independently. An outer SQLite transaction
    // would force a full roundup projection rebuild for every item in the batch.
    return {
      results: input.changes.map(({ storyId, ...change }) => {
        try {
          return { storyId, state: store.reading.generatedStoryState(storyId, change) }
        } catch {
          return { storyId, error: "write_failed" }
        }
      }),
    }
  }
  const storyReaderPath = /^\/processing\/stories\/([^/]+)\/reader-state$/.exec(path)
  if (storyReaderPath && (method === "POST" || method === "GET")) {
    const changes = method === "POST" ? storyStateChangeSchema.parse(body) : undefined
    return store.reading.generatedStoryState(storyReaderPath[1]!, changes)
  }
  if (path === "/schedule") {
    if (method === "GET") return store.schedule.snapshot()
    if (method === "PUT") {
      const input = z
        .object({ expectedRevision: revision, config: scheduleConfig })
        .strict()
        .parse(body)
      if (input.config.scope?.mode === "rules" && legacyRuleUpgradePreview(store).required)
        throw new AutomationError("legacy_scope_migration_required")
      const knownSources = new Set(store.sources().map((source) => source.key))
      if (input.config.sourceKeys.some((sourceKey) => !knownSources.has(sourceKey)))
        throw new AutomationError("invalid_target")
      return store.schedule.save(input.config as ProcessingScheduleInput, input.expectedRevision)
    }
  }
  if (path === "/processing/list-loaded" && method === "POST") return processListLoaded(store, body)
  if (path === "/runs") {
    if (method === "GET")
      return { runs: store.schedule.triggers(), reports: store.processingState.reports() }
    if (method === "POST") {
      const input = z.object({ requestId: z.uuid() }).strict().parse(body)
      if (!store.automation.releases().length) throw new AutomationError("invalid_target")
      return store.schedule.manual(input.requestId, new Date())
    }
  }
  if (path === "/reading-snapshot") {
    if (method === "GET") return readingSnapshotResponse(store, store.reading.snapshot())
    if (method === "POST") {
      const input = z
        .object({
          snapshotId: z.uuid().optional(),
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(50).optional(),
          view: z
            .enum([
              "smart",
              "standalone",
              "all",
              "hidden",
              "pending",
              "skipped",
              "failed",
              "stories",
            ])
            .optional(),
        })
        .strict()
        .parse(body)
      return store.reading.page(input) satisfies ReadingSnapshotPageResponse
    }
  }
  if (path === "/reading-snapshot/refresh" && method === "POST") {
    z.object({}).strict().parse(body)
    return readingSnapshotResponse(store, store.reading.refresh())
  }
  const researchPackPath = /^\/research-pack\/([^/]+)$/.exec(path)
  if (researchPackPath && method === "GET")
    return store.reading.researchPack(researchPackPath[1]!) satisfies ResearchPackResponse
  const storyDigestPath = /^\/processing\/stories\/([^/]+)\/digest$/.exec(path)
  if (storyDigestPath && (method === "GET" || method === "POST")) {
    // 指定版本读取正文，避免后台追加版本改变正在阅读的内容。
    const requested =
      method === "POST"
        ? z.object({ revision: positiveInteger.optional() }).strict().parse(body).revision
        : undefined
    const digest = store.reading.storyDigest(storyDigestPath[1]!, requested)
    return (
      digest.status === "ready"
        ? { ...digest, attention: storyAttention(store, digest.storyId, digest.revision) }
        : digest
    ) satisfies StoryDigestResponse
  }
  if (path === "/processing/roles" && method === "GET")
    // 时间线角色投影不受计划范围限制：时间线覆盖全部订阅，只取当前 input。
    return { roles: store.reading.roles() } satisfies ProcessingEntryRolesResponse
  if (path === "/processing/entry-results" && method === "GET")
    return buildProcessingEntryResults(store)

  if (path === "/processing/entries" && method === "GET")
    return { entries: entryView(store) } satisfies ProcessingEntryListResponse

  const duplicateGroupPath = /^\/processing\/entries\/(\d+)\/duplicates$/.exec(path)
  if (duplicateGroupPath && (method === "GET" || method === "POST")) {
    owner(store)
    const page = z
      .object({
        offset: revision.default(0),
        limit: positiveInteger.max(50).default(20),
        expectedFingerprint: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .strict()
      .parse(method === "POST" ? body : {})
    return processingDuplicateGroup(
      store,
      positiveInteger.parse(Number(duplicateGroupPath[1])),
      page,
    )
  }

  const entryDetailPath = /^\/processing\/entries\/(\d+)$/.exec(path)
  if (entryDetailPath && method === "GET") {
    const seq = positiveInteger.parse(Number(entryDetailPath[1]))
    // 将条目范围下推至数据库，详情保留列表字段及完整决定。
    owner(store)
    const item = entryView(store, [seq])[0]
    const input = store.automation.inputs([seq])[0]
    const published = store.processingState.published([seq])[0]
    if (
      !item ||
      !input ||
      !store.sources().some((source) => source.key === input.sourceKey) ||
      store.stories.isMaterialWithdrawn(input.seq)
    )
      throw new AutomationError("invalid_target")
    return {
      // 版本标识供时间线校验索引与懒加载间的正文更新，避免打开另一代结果。
      entry: {
        ...item,
        input: input.body,
        contentVersion: input.contentVersion,
        decisionId: published?.decisionId ?? null,
        decision: published?.decision ?? null,
      },
    } satisfies ProcessingEntryDetailResponse
  }

  const explanationPath = /^\/processing\/entries\/(\d+)\/explanation$/.exec(path)
  if (explanationPath && method === "GET") {
    const seq = positiveInteger.parse(Number(explanationPath[1]))
    const input = store.automation.inputs([seq]).find((item) => item.current)
    if (!input || !store.sources().some((source) => source.key === input.sourceKey))
      throw new AutomationError("invalid_target")
    const published = store.processingState.published([seq])[0]
    const release =
      input.releaseVersion === null ? null : store.automation.release(input.releaseVersion)
    // 已完成结果使用执行当时的上下文和发布版本解释，避免把新草稿伪装成旧决定的原因。
    const context =
      published?.decision.context ??
      processingRuleInput(
        store,
        input.sourceKey,
        input.body,
        sourceText(input.body.content ?? ""),
        store.processingState.material(input) === "complete",
      )
    const instructions = release ? compileInstructions(release, context) : null
    return {
      sourceId: context.source_id,
      releaseVersion: input.releaseVersion,
      globalInstructions: instructions?.global.markdown ?? null,
      rules:
        instructions?.matches.map((match) => ({
          id: match.ruleId,
          name: release!.rules.find((rule) => rule.id === match.ruleId)!.name,
          state: match.state,
        })) ?? [],
      shadowed: instructions?.shadowed ?? [],
      pending: !published,
    }
  }

  const entryPath = /^\/processing\/entries\/(\d+)\/(override|undo|retry)$/.exec(path)
  if (entryPath) {
    const seq = positiveInteger.parse(Number(entryPath[1]))
    const action = entryPath[2]
    if (action === "override" && method === "POST") {
      const input = z
        .object({ mode: z.enum(["restore", "hide", "automatic"]), expectedRevision: revision })
        .strict()
        .parse(body)
      const previousFingerprint = store.reading.projectionFingerprint()
      const affected = store.reading.roleAffectedInputSeqs([seq])
      let result: ReturnType<typeof store.processingState.setOverride> | undefined
      store.transaction(() => {
        result = store.processingState.setOverride(seq, input.mode, input.expectedRevision)
        store.stories.invalidateInputs([seq])
      })
      // 覆盖改变隐藏结论，立刻刷新角色投影，时间线重拉时不能仍看到旧结论。
      store.reading.rebuildRoleProjection(affected, previousFingerprint)
      return result!
    }
    if (action === "undo" && method === "POST") {
      const input = z.object({ expectedRevision: revision }).strict().parse(body)
      const previousFingerprint = store.reading.projectionFingerprint()
      const affected = store.reading.roleAffectedInputSeqs([seq])
      let result: ReturnType<typeof store.processingState.undoOverride> | undefined
      store.transaction(() => {
        result = store.processingState.undoOverride(seq, input.expectedRevision)
        store.stories.invalidateInputs([seq])
      })
      store.reading.rebuildRoleProjection(affected, previousFingerprint)
      return result!
    }
    if (action === "retry" && method === "POST") {
      z.object({}).strict().parse(body)
      if (!store.processingState.retry(seq)) throw new AutomationError("invalid_target")
      return { inputSeq: seq, status: "pending" }
    }
  }
  if (path === "/stories" && method === "GET") {
    const readerId = owner(store)
    return {
      stories: store.stories
        .list()
        .map((listedStory) => {
          // 活跃 Story 只展示仍可作为当前快照读取的标题；修复中的条目保留旧版本标题便于定位。
          const link = store.stories.resolveLink(listedStory.id)
          if (link.kind === "missing") return null
          const story = link.story
          const title =
            link.kind === "current"
              ? link.revision.title
              : (store.stories.revision(story.id, story.currentRevision)?.title ?? null)
          return { story, title, readStatus: store.stories.readStatus(story.id, readerId) }
        })
        .filter((story): story is StoriesListResponse["stories"][number] => story !== null),
    } satisfies StoriesListResponse
  }
  const revisionPath = /^\/stories\/([^/]+)\/revisions\/(\d+)$/.exec(path)
  if (revisionPath && method === "GET")
    return {
      revision: store.stories.revision(
        revisionPath[1]!,
        positiveInteger.parse(Number(revisionPath[2])),
      ),
    }
  if (path === "/stories/merge" && method === "POST") {
    const input = z
      .object({
        keepStoryId: z.uuid(),
        mergeStoryId: z.uuid(),
        expectedKeepRevision: positiveInteger,
        expectedMergedRevision: positiveInteger,
      })
      .strict()
      .parse(body)
    owner(store)
    return new StoryCorrectionService(store.stories).merge(input)
  }
  const splitPreviewPath = /^\/stories\/([^/]+)\/split-preview$/.exec(path)
  if (splitPreviewPath && method === "GET") {
    // 人工确认前只读返回冻结成员，不触发重处理、恢复旧正文或改变Story状态。
    owner(store)
    return store.stories.independentSplitPreview(z.uuid().parse(splitPreviewPath[1]))
  }
  const splitPath = /^\/stories\/([^/]+)\/split$/.exec(path)
  if (splitPath && method === "POST") {
    const input = z
      .object({
        expectedRevision: positiveInteger,
        groups: z.array(z.array(positiveInteger).min(2).max(10000)).max(1000),
        independentInputSeqs: z.array(positiveInteger).max(10000).default([]),
      })
      .strict()
      .parse(body)
    owner(store)
    return new StoryCorrectionService(store.stories).split({
      storyId: z.uuid().parse(splitPath[1]),
      ...input,
    })
  }
  const storyPath = /^\/stories\/([^/]+)$/.exec(path)
  if (storyPath) {
    const storyId = storyPath[1]!
    if (method === "GET") return store.stories.resolveLink(storyId) satisfies StoryLinkResponse
    if (method === "POST") {
      const input = z.object({ revision: positiveInteger.optional() }).strict().parse(body)
      store.stories.markRead(storyId, owner(store), input.revision)
      return { storyId, readStatus: store.stories.readStatus(storyId, owner(store)) }
    }
  }
  const removeMemberPath = /^\/stories\/([^/]+)\/remove-member$/.exec(path)
  if (removeMemberPath && method === "POST") {
    const input = z
      .object({ expectedRevision: positiveInteger, inputSeq: positiveInteger })
      .strict()
      .parse(body)
    return store.stories.removeMember(removeMemberPath[1]!, input.expectedRevision, input.inputSeq)
  }
  const materialPath = /^\/materials\/(\d+)\/withdraw$/.exec(path)
  if (materialPath && method === "POST") {
    const input = z
      .object({ reason: z.string().trim().min(1).max(2000) })
      .strict()
      .parse(body)
    return store.stories.withdrawMaterial(
      positiveInteger.parse(Number(materialPath[1])),
      input.reason,
    )
  }
  const correctionPath = /^\/corrections\/([^/]+)\/undo$/.exec(path)
  if (correctionPath && method === "POST") {
    z.object({}).strict().parse(body)
    return store.stories.undoCorrection(correctionPath[1]!)
  }
  return undefined
}

// 仅追加“或”分支时，旧版已经命中的全文证据仍能证明新版命中；收窄范围或改变动作必须重新判定。
function xDimDisplayVersions(previous: RuleSet, active: RuleSet | null) {
  const versions = new Map<string, { from: number; to: number }>()
  for (const rule of previous.rules) {
    if (
      !rule.enabled ||
      !rule.actions.some(
        (a) => a.type === "local_filter" && a.mode === "dim" && a.reviewMedia === "x_post",
      )
    )
      continue
    const current = active?.rules.find((r) => r.id === rule.id && r.enabled)
    if (!current) continue
    if (current.version === rule.version) {
      // 同 ID 规则删除重建也可能复用版本号，动作或条件不一致不能投影旧证据。
      if (!isDeepStrictEqual(rule, current)) continue
    } else {
      const oldWhen = rule.when,
        newWhen = current.when
      if (
        current.version < rule.version ||
        !("anyOf" in oldWhen && "anyOf" in newWhen) ||
        newWhen.anyOf.length <= oldWhen.anyOf.length ||
        !isDeepStrictEqual(oldWhen.anyOf, newWhen.anyOf.slice(0, oldWhen.anyOf.length)) ||
        !isDeepStrictEqual({ ...rule, when: newWhen, version: current.version }, current)
      )
        continue
    }
    versions.set(rule.id, { from: rule.version, to: current.version })
  }
  return versions
}

export function buildProcessingEntryResults(
  store: Store,
  entryIds?: readonly string[],
): ProcessingEntryResultsResponse {
  const inputSeqs = entryIds ? store.automation.entryInputSeqs(entryIds) : undefined
  owner(store)
  const attentionConfig = currentAttentionConfig(store)
  const availableSources = new Set(store.sources().map((source) => source.key))
  const releases = new Map<
    number,
    { config: RuleSet; dimVersions: ReturnType<typeof xDimDisplayVersions> } | null
  >()
  // 名称展示与规则匹配共用同一代已核验判断，避免把标签 ID 当作置信度为 1 的判断。
  const semanticAssessments = store.semantics.tagAssessmentsByInput(inputSeqs)
  const semanticTags = new Map(
    [...semanticAssessments].map(([seq, assessments]) => [
      seq,
      assessments.filter((item) => item.state === "present").map((item) => item.tagId),
    ]),
  )
  const semanticEntities = store.semantics.presentEntitiesByInput(inputSeqs)
  // 时间线只轮询身份和标签索引，正文与完整证据在用户点击后才读取。
  const entries: Array<
    ProcessingEntryResultsResponse["results"][number] & { hasResult: boolean; processed: boolean }
  > = []
  for (const { input, decision, decisionId } of store.processingState.publishedEntryResults(
    inputSeqs,
  )) {
    if (
      input.releaseVersion === null ||
      !availableSources.has(input.sourceKey) ||
      store.stories.isMaterialWithdrawn(input.seq)
    )
      continue
    if (!releases.has(input.releaseVersion)) {
      const config = store.automation.release(input.releaseVersion)
      releases.set(
        input.releaseVersion,
        config ? { config, dimVersions: xDimDisplayVersions(config, attentionConfig) } : null,
      )
    }
    const release = releases.get(input.releaseVersion)
    if (!release) continue
    const { config, dimVersions } = release
    // 发布时已固化匹配规则，不能为每次轮询重解析完整规则与每条规则的语义上下文。
    const matched = config.rules.filter((rule) => decision.matchedRuleIds.includes(rule.id))
    // 处理状态取执行时实际命中的 AI 规则；仅摘要变换才暴露可打开的 AI 结果。
    const hasAttention = !!attentionConfig?.rules.some(
      (rule) => rule.enabled && rule.actions.some((action) => action.type === "attention"),
    )
    const processed =
      matched.some(
        (rule) =>
          rule.actions.some(
            (action) => action.type !== "local_filter" || action.reviewMedia !== "x_post",
          ) &&
          (ruleUsesAI(rule) || ruleRequiresSemantics(rule)),
      ) ||
      decision.hasSemanticProfile ||
      hasAttention
    const xDimMatches = decision.xDimMatches?.flatMap((match) => {
      const version = dimVersions.get(match.ruleId)
      return version?.from === match.ruleVersion ? [{ ...match, ruleVersion: version.to }] : []
    })
    const xDim =
      decision.xDimBodyHash && xDimMatches?.length
        ? { xDimMatches, xDimBodyHash: decision.xDimBodyHash }
        : null
    // 虚化可随 keep 或 needs_context 返回；没有语义结果时不冒充 AI 处理或摘要。
    if (!processed && !xDim) continue
    const hasExistingResult =
      decision.hasSemanticProfile ||
      (decision.hasSummary &&
        matched.some((rule) => rule.actions.some((action) => action.type === "ai_transform"))) ||
      !!decision.pendingPolicyFields?.length ||
      hasAttention
    entries.push({
      itemId: input.itemId,
      sourceKey: input.sourceKey,
      sourceId: input.body.feedId
        ? `${input.body.feedKind ?? "feed"}/${input.body.feedId}`
        : /^(?:feed|inbox)\//u.test(decision.context.source_id ?? "")
          ? decision.context.source_id
          : /^(?:feed|inbox)\//u.test(input.sourceKey)
            ? input.sourceKey
            : null,
      inputSeq: input.seq,
      decisionId,
      contentVersion: input.contentVersion,
      releaseVersion: input.releaseVersion,
      ...decisionSignals(
        decision,
        attentionConfig,
        semanticAssessments.get(input.seq),
        semanticEntities.get(input.seq),
      ),
      ...(semanticTags.has(input.seq) ? { semanticTags: semanticTags.get(input.seq)! } : {}),
      ...(semanticAssessments.has(input.seq)
        ? { semanticAssessments: semanticAssessments.get(input.seq)! }
        : {}),
      ...(semanticEntities.has(input.seq)
        ? { semanticEntities: semanticEntities.get(input.seq)! }
        : {}),
      ...xDim,
      ...(xDim && !hasExistingResult ? { xDimOnly: true } : {}),
      processed,
      hasResult: !!xDim || hasExistingResult,
    })
  }
  return {
    processed: entries.flatMap(({ itemId, sourceKey, sourceId, processed }) =>
      processed ? [{ itemId, sourceKey, sourceId }] : [],
    ),
    results: entries.flatMap(({ hasResult, processed: _processed, ...result }) =>
      hasResult ? [result] : [],
    ),
  } satisfies ProcessingEntryResultsResponse
}

// 版本未变时不读取语义索引、解析摘要或重新生成整份响应。
export function processingEntryResults(
  store: Store,
  knownVersion?: string,
  entryIds?: readonly string[],
) {
  return cachedProcessingEntryResults(
    store,
    knownVersion,
    () => buildProcessingEntryResults(store, entryIds),
    entryIds ? JSON.stringify([...new Set(entryIds)].sort()) : "all",
  )
}

import type { ConditionSet } from "@follow/information-core"
import { legacyProcessingRules } from "@follow/information-core"

import type { AIConfigStore } from "./ai-config"
import { expandXContexts } from "./content-identity"
import type { FoloReader, SourceEntry } from "./folo"
import { inspectMaterialContext, missingMaterialContext } from "./material-context"
import { processingRuleInput } from "./processing-context"
import {
  activeDedupeActions,
  MAX_SEMANTIC_DEDUPE_BATCHES,
  prepareSemanticDedupe,
  runSemanticDedupe,
} from "./processing-dedupe"
import type { EntryProcessingResult } from "./processing-engine"
import { runEntryProcessing, settleReadStates } from "./processing-engine"
import { listLoadSourceKeys } from "./processing-list-load"
import { fairProcessingBatches } from "./processing-priority"
import { inputReadState } from "./processing-read-state"
import {
  matchesAIRule,
  resolveAIRuleSourceKeys,
  runnableReleasedConfig,
} from "./processing-rule-scope"
import type { ProcessingTriggerStatus } from "./processing-schedule"
import { SharedAnalysisSession } from "./processing-shared-analysis"
import type { SourceSyncResult } from "./processing-source-sync"
import { acquireSources, refreshSourceSnapshot } from "./processing-source-sync"
import { errorCode, sourceText } from "./service"
import type { Store } from "./store"
import { runStoryAggregation } from "./story-engine"
import { runStoryRepair } from "./story-repair"

type PresentationResult = {
  dedupe: Awaited<ReturnType<typeof runSemanticDedupe>>
  repair: Awaited<ReturnType<typeof runStoryRepair>>
  stories: Awaited<ReturnType<typeof runStoryAggregation>>[]
}

// 用量和已落实结果跨批累计，待处理状态取末次全范围结算，避免旧候选重复计入待办。
function mergePresentationResults(passes: readonly PresentationResult[]): PresentationResult {
  const latest = structuredClone(passes.at(-1)!)
  if (passes.some((pass) => pass.dedupe.decisionsObservationError))
    latest.dedupe.decisionsObservationError = "audit_unavailable"
  for (const pass of passes.slice(0, -1)) {
    for (const key of [
      "batches",
      "candidates",
      "duplicates",
      "exactDuplicates",
      "sharedComparisons",
      "relationCacheHits",
      "dedicatedComparisons",
      "unknownUsageRequests",
    ] as const)
      latest.dedupe[key] += pass.dedupe[key]
    if (pass.dedupe.decisionsRequests)
      latest.dedupe.decisionsRequests =
        (latest.dedupe.decisionsRequests ?? 0) + pass.dedupe.decisionsRequests
    for (const key of ["inputTokens", "outputTokens", "cachedInputTokens"] as const) {
      latest.dedupe.usage[key] = (latest.dedupe.usage[key] ?? 0) + (pass.dedupe.usage[key] ?? 0)
      latest.repair.usage[key] = (latest.repair.usage[key] ?? 0) + (pass.repair.usage[key] ?? 0)
    }
    latest.repair.repaired.unshift(...pass.repair.repaired)
    latest.repair.independent.unshift(...pass.repair.independent)
    latest.stories.unshift(
      ...pass.stories.map((story) => ({
        ...story,
        pending: [],
        failures: [],
      })),
    )
  }
  return latest
}

// 空闲轮询每秒运行，但订阅发现按分钟刷新；待处理的显式批次仍立即刷新。
// 每个可安全交接的执行片段至多4个小批，剩余目标保留原截止时间独立续跑。
export const MAX_PROCESSING_BATCHES_PER_RUN = 4
const MAX_SOURCE_ROUNDS_PER_RUN = 4
const inventoryRefreshTimes = new WeakMap<Store, number>()

type SchedulePhase = "eligibility" | "inventory" | "tick" | "claim"

export type ProcessingWorkerOptions = {
  store: Store
  reader: () => Promise<FoloReader>
  aiConfig: AIConfigStore
  runtimeDir: string
  acquire?: typeof acquireSources
  processEntries?: typeof runEntryProcessing
  aggregate?: typeof runStoryAggregation
  repair?: typeof runStoryRepair
  dedupe?: typeof runSemanticDedupe
  reportScheduleBusy?: (event: { phase: SchedulePhase; sqliteErrcode: number }) => void
}

async function prepareProcessing(options: ProcessingWorkerOptions, signal: AbortSignal) {
  const { store } = options
  let phase: SchedulePhase = "eligibility"
  try {
    if (!store.ownerId || signal.aborted) return null
    const cancelled = store.schedule.cancelPausedAutomatic()
    if (!store.schedule.canRun()) return { cancelled }
    if (!store.schedule.snapshot().config || !store.automation.releases().length) return null
    // 三项新动作由独立执行器处理，不能因为总开关开启再唤醒整套旧模型流水线。
    const active = store.automation.effective().config
    const legacy = active ? legacyProcessingRules(active) : null
    if (
      active?.rules.some((rule) =>
        rule.actions.some((action) => "engine" in action && action.engine === "content"),
      ) &&
      !legacy?.rules.some((rule) => rule.enabled)
    )
      return null
    // 零匹配也必须先发现新增订阅，不能被旧规则范围提前截断。
    const now = Date.now()
    const hasPendingTrigger = store.schedule.hasPendingTrigger()
    if (!hasPendingTrigger && now - (inventoryRefreshTimes.get(store) ?? 0) < 60_000) return null
    inventoryRefreshTimes.set(store, now)
    phase = "inventory"
    const inventory = await refreshSourceSnapshot(store, options.reader, signal)
    const ruleSources =
      store.schedule.snapshot().config?.scope.mode === "rules"
        ? resolveAIRuleSourceKeys(store, legacy)
        : null
    // 规则停用或暂时没有匹配来源时，旧队列也不能重新触发模型。
    if (ruleSources?.length === 0) return null
    phase = "tick"
    store.schedule.tick(new Date())
    if (!store.automation.releases().length) return null
    phase = "claim"
    const trigger = store.schedule.claim(new Date(), 30 * 60_000)
    return { trigger, inventory, ruleSources }
  } catch (error) {
    const sqliteErrcode = error instanceof Error && "errcode" in error ? error.errcode : undefined
    if (
      typeof sqliteErrcode !== "number" ||
      (sqliteErrcode & 255) !== 5 ||
      !options.reportScheduleBusy
    )
      throw error
    // 领取前遇到写锁且当前事务已回滚；等下一轮正常调度，本轮没有已发送的模型请求。
    options.reportScheduleBusy({ phase, sqliteErrcode })
    return null
  }
}

// 调度只领取明确保存的范围；尚未选择来源或发布规则时不会生成模型请求。
export async function runProcessingWorker(options: ProcessingWorkerOptions, signal: AbortSignal) {
  const prepared = await prepareProcessing(options, signal)
  if (!prepared) return null
  if ("cancelled" in prepared) return prepared.cancelled
  const { store } = options
  const { trigger, inventory, ruleSources } = prepared
  if (!trigger?.leaseToken) return null
  if (ruleSources)
    trigger.sourceKeys = trigger.sourceKeys.filter((key) => ruleSources.includes(key))
  const lease = trigger.leaseToken
  // 已排队的固定范围和手动批次也使用最新订阅可见性。
  const hiddenSources = new Set(
    inventory.sources.filter((source) => source.hideFromTimeline).map((source) => source.key),
  )
  if (trigger.sourceKeys.some((key) => hiddenSources.has(key))) {
    trigger.sourceKeys = trigger.sourceKeys.filter((key) => !hiddenSources.has(key))
    if (!trigger.sourceKeys.length) {
      store.schedule.finish(trigger.id, lease, "cancelled", new Date())
      return { id: trigger.id, status: "cancelled" as const }
    }
  }
  const listTargets = trigger.kind === "list_loaded" ? (trigger.targets ?? []) : undefined
  if (listTargets) {
    // 领取后重新验证开关、当前发布规则及来源；暂停或撤销规则不能被旧队列绕过。
    const allowed = listLoadSourceKeys(store)
    const current = store.schedule.snapshot()
    trigger.targets =
      current.revision !== trigger.configRevision
        ? []
        : listTargets.filter((target) => allowed.has(target.sourceKey))
    trigger.sourceKeys = [...new Set(trigger.targets.map((target) => target.sourceKey))]
    if (!trigger.targets.length) {
      store.schedule.finish(trigger.id, lease, "cancelled", new Date())
      return { id: trigger.id, status: "cancelled" as const }
    }
  }
  const targetMatches = (input: { sourceKey: string; itemId: string }) =>
    trigger.targets === undefined ||
    trigger.targets.some(
      (target) => target.sourceKey === input.sourceKey && target.itemId === input.itemId,
    )
  // 失败续跑只消费既有批次当前授权的未读目标，不扩大列表范围或历史窗口。
  const failedTargets = () => {
    const active = store.automation.effective().config
    return store.automation.processingInputs(trigger).filter((input) => {
      const publishedAt = Date.parse(input.body.publishedAt)
      if (
        !input.current ||
        input.status !== "failed" ||
        input.releaseVersion === null ||
        !trigger.sourceKeys.includes(input.sourceKey) ||
        !targetMatches(input) ||
        !Number.isFinite(publishedAt) ||
        publishedAt < Date.parse(trigger.historySince) ||
        publishedAt > Date.parse(trigger.cutoffAt) ||
        inputReadState(input, store.entry.bind(store)) !== false
      )
        return false
      const release = store.automation.release(input.releaseVersion)
      if (!active || !release) return false
      const entry = store.entry(input.sourceKey, input.itemId) ?? input.body
      const context = processingRuleInput(
        store,
        input.sourceKey,
        entry,
        sourceText(entry.content ?? ""),
        store.processingState.material(input) === "complete",
      )
      return (
        matchesAIRule(active, context) &&
        matchesAIRule(runnableReleasedConfig(release, active, context), context)
      )
    })
  }
  let status: Exclude<ProcessingTriggerStatus, "pending" | "running"> = "succeeded"
  try {
    expandXContexts(store)
    const metadataInputs = store.automation.contextInputs()
    let previousContexts = contextFingerprints(store, metadataInputs)
    const continuation = trigger.dedupeKey.startsWith("work:") && trigger.targets !== undefined
    const history = trigger.kind === "catchup" && trigger.dedupeKey.startsWith("history:")
    const scanContinuation =
      trigger.dedupeKey.startsWith("scan:") ||
      (history && trigger.dedupeKey.split(":").length === 2)
    const skipSources = Boolean(listTargets || continuation)
    const foloSourceKeys = skipSources
      ? []
      : trigger.sourceKeys.filter((key) => !key.startsWith("x/search/"))
    const sourceProgress = new Map<string, SourceSyncResult>()
    let remainingSourceKeys = foloSourceKeys
    const sources: SourceSyncResult[] = []
    const xSources: SourceSyncResult[] = []
    for (const key of (skipSources ? [] : trigger.sourceKeys).filter((key) =>
      key.startsWith("x/search/"),
    )) {
      const query = store.xQueries.list().find((item) => item.sourceKey === key)
      const state = query ? store.xQueries.state(query.id) : null
      xSources.push({
        sourceKey: key,
        pages: 0,
        entries: 0,
        coverage: state?.status === "complete" ? "end" : "pending",
        failure: state?.failure ?? null,
      })
    }
    sources.push(...xSources)
    const sourceReady = (key: string) =>
      skipSources ||
      (sourceProgress.get(key)?.pages ?? 0) > 0 ||
      xSources.some((source) => source.sourceKey === key && source.coverage === "end")
    const attempted = new Set<string>()
    const knownTargets = new Map<string, { sourceKey: string; itemId: string }>()
    const identity = (input: { sourceKey: string; itemId: string }) =>
      JSON.stringify([input.sourceKey, input.itemId])
    const queueInputs = () => store.automation.processingInputs(trigger).filter(targetMatches)
    let processedBatches = 0
    let readSkipped = 0
    let retriedFailures = false
    const sharedAnalysis = new SharedAnalysisSession({
      store,
      triggerId: trigger.id,
      aiConfig: options.aiConfig,
      runtimeDir: options.runtimeDir,
      sourceKeys: trigger.sourceKeys,
      cutoffAt: trigger.cutoffAt,
    })
    await sharedAnalysis.restore(
      store.automation
        .processingInputs(trigger, true)
        .filter(
          (input) =>
            input.current &&
            trigger.sourceKeys.includes(input.sourceKey) &&
            targetMatches(input) &&
            inputReadState(input, store.entry.bind(store)) === false &&
            Date.parse(input.body.publishedAt) >= Date.parse(trigger.historySince) &&
            Date.parse(input.body.publishedAt) <= Date.parse(trigger.cutoffAt),
        ),
    )
    const material = { complete: 0, missing: 0, failed: 0 }
    let entries: EntryProcessingResult = {
      completed: 0,
      pending: 0,
      failures: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    }
    const runProgress = () => {
      const activeRows = store.progressScope(trigger)
      const current = new Map(activeRows.map((input) => [identity(input), input] as const))
      for (const input of activeRows)
        if (input.read !== true)
          knownTargets.set(identity(input), { sourceKey: input.sourceKey, itemId: input.itemId })
      const result = {
        total: knownTargets.size,
        completed: 0,
        queued: 0,
        running: 0,
        waitingMaterial: 0,
        waitingContext: 0,
        failed: 0,
        deferred: 0,
        skipped: 0,
        sourcesRemaining: remainingSourceKeys.length,
        remaining: 0,
      }
      // 已在当前队列投影中的目标直接复用，只有本轮已完成/移出队列的目标需要补查。
      const extraTargets = [...knownTargets.values()].filter(
        (target) => !current.has(identity(target)),
      )
      for (const input of store.progressTargets(extraTargets)) current.set(identity(input), input)
      for (const target of knownTargets.values()) {
        const input = current.get(identity(target))
        if (input?.status === "succeeded") result.completed++
        else if (!input || input.read === true || input.status === "skipped") result.skipped++
        else if (input.status === "running") result.running++
        else if (input.status === "failed") result.failed++
        else if (input.read === null) result.waitingContext++
        else if (["missing", "failed"].includes(input.material ?? "")) result.waitingMaterial++
        else if (attempted.has(identity(input))) result.deferred++
        else result.queued++
      }
      result.remaining =
        result.queued +
        result.running +
        result.waitingMaterial +
        result.waitingContext +
        result.deferred
      return result
    }
    // 在慢步骤开始前发布阶段，调试侧栏不会在去重或汇总期间仍显示「单篇处理」。
    const reportPhase = (
      phase: string,
      currentEntries = entries,
      extra: Partial<PresentationResult> = {},
    ) => {
      const previous = store.processingState.reports(trigger.id)[0]?.report
      const snapshot = runProgress()
      store.processingState.report(trigger.id, {
        ...(previous && typeof previous === "object" ? previous : {}),
        ...extra,
        inventory: {
          snapshot: inventory.snapshot,
          failure: inventory.failure,
          syncedAt: inventory.syncedAt,
        },
        sources,
        material: { ...material },
        entries: { ...currentEntries, pending: snapshot.remaining },
        progress: snapshot,
        phase,
        progressAt: new Date().toISOString(),
      })
    }
    // 每个已发布小批立即结算展示，后续慢文章不能阻塞已完成材料的去重和综述。
    const presentationPasses: PresentationResult[] = []
    const settlePresentation = async (
      targets: readonly { sourceKey: string; itemId: string }[] | undefined,
    ): Promise<PresentationResult> => {
      // 当前单篇和旧格式身份都先经过事件登记核验，去重才能读取同一份确认归属。
      store.synchronizeEvents()
      // 单篇发布后先落实覆盖关系，再把保留材料交给综述，重复报道不冒充独立证据。
      reportPhase("dedupe")
      const dedupe = await (options.dedupe ?? runSemanticDedupe)({
        store,
        aiConfig: options.aiConfig,
        runtimeDir: options.runtimeDir,
        signal,
        targets,
        sourceKeys: trigger.sourceKeys,
        cutoffAt: trigger.cutoffAt,
        maxBatches: Math.max(
          0,
          MAX_SEMANTIC_DEDUPE_BATCHES -
            presentationPasses.reduce((sum, pass) => sum + pass.dedupe.batches, 0),
        ),
        preparedEvaluations: sharedAnalysis.dedupeEvaluations,
        triggerId: trigger.id,
      })
      const dedupeFingerprints = new Set(
        activeDedupeActions(store.automation.effective().config).map(
          (action) => action.fingerprint,
        ),
      )
      const hiddenInputSeqs = store.dedupe.merges(dedupeFingerprints).map((merge) => merge.hide.seq)
      // 每个已发布版本按自己的综合指令执行，不能把新草稿混进旧版本决策。
      // 历史只保留主键和版本；修复、各版聚合分别按小批遍历，避免常驻全库完整决定。
      let historicalPointers: ReturnType<typeof store.processingState.publishedPointers> | undefined
      const readPointers = () => (historicalPointers ??= store.processingState.publishedPointers())
      // Repair 已收到按原始身份定向读取器；默认路径不应为了备用 iterable 提前扫描历史。
      const decisions = {
        *[Symbol.iterator]() {
          yield* store.processingState.scanPublished(readPointers().map((item) => item.seq))
        },
      }
      const releasedRuleSets = store.automation.releases().map((release) => ({
        version: release.version,
        config: runnableReleasedConfig(
          store.automation.release(release.version)!,
          store.automation.effective().config,
        ),
      }))
      // 先修复既有 Story，保留原身份，再允许新增事件聚合，避免修复对象被复制成新 Story。
      reportPhase("repair")
      const repair = await (options.repair ?? runStoryRepair)({
        decisions,
        // 必须按原始身份找当前输入，不能把已失效的旧成员 seq 当成修复范围。
        decisionsForOrigins: (origins) =>
          store.processingState.scanPublished(
            origins.flatMap((origin) => {
              const input = store.automation.current(origin.sourceKey, origin.itemId)
              return input ? [input.seq] : []
            }),
          ),
        currentEntry: store.entry.bind(store),
        ruleSets: releasedRuleSets.map((release) => release.config),
        releasedRuleSets,
        stories: store.stories,
        aiConfig: options.aiConfig,
        runtimeDir: options.runtimeDir,
        signal,
        targets,
      })
      const repairedMembers = repair.repaired.flatMap(
        (item) =>
          store.stories.currentSnapshot(item.storyId)?.members.map((member) => member.inputSeq) ??
          [],
      )
      // 纯标签依赖/阅读规则仍可触发单篇处理，但没有当前旧聚合动作时，旧历史版本不能产生新故事。
      const hasAggregate = (config: ReturnType<typeof store.automation.effective>["config"]) =>
        !!config &&
        legacyProcessingRules(config).rules.some(
          (rule) => rule.enabled && rule.actions.some((action) => action.type === "ai_aggregate"),
        )
      const stories: PresentationResult["stories"] = []
      if (!options.aggregate && !hasAggregate(store.automation.effective().config)) {
        store.synchronizeEvents()
        return { dedupe, repair, stories }
      }
      const pointers = readPointers()
      const versions = [...new Set(pointers.map((item) => item.releaseVersion))]
      const overrides = new Map(
        store.processingState.overrides().map((item) => [item.inputSeq, item.mode]),
      )
      reportPhase("stories")
      for (const version of versions) {
        if (signal.aborted) break
        const publishedRuleSet = version === null ? null : store.automation.release(version)
        if (!publishedRuleSet) continue
        const ruleSet = runnableReleasedConfig(
          publishedRuleSet,
          store.automation.effective().config,
        )
        if (!options.aggregate && !hasAggregate(ruleSet)) continue
        const versionSeqs = pointers
          .filter((item) => item.releaseVersion === version && overrides.get(item.seq) !== "hide")
          .map((item) => item.seq)
        const versionScope = new Set(versionSeqs)
        stories.push(
          await (options.aggregate ?? runStoryAggregation)({
            // 定向旧材料与主候选共用版本、人工隐藏范围，不能因按需读取扩大可用证据。
            decisionsForInputs: (inputSeqs) =>
              store.processingState.scanPublished(inputSeqs.filter((seq) => versionScope.has(seq))),
            decisions: store.processingState.scanPublished(versionSeqs),
            ruleSet,
            currentEntry: store.entry.bind(store),
            alreadyClaimedInputSeqs: repairedMembers,
            hiddenInputSeqs,
            sharedGroups: sharedAnalysis.storyGroups,
            stories: store.stories,
            articleAudit:
              store.ownerId && store.contentTags?.articleRecord
                ? {
                    owner: store.ownerId,
                    sink: store.contentTags.articleRecord,
                    triggerId: trigger.id,
                  }
                : undefined,
            aiConfig: options.aiConfig,
            runtimeDir: options.runtimeDir,
            signal,
            targets,
            sameEventEligible: (published, eventMentionIndex) => {
              const memberships = store.events.entryEvents(published.input)
              return (
                (eventMentionIndex === undefined && !memberships.length) ||
                store.events.confirmedEventIdsForMembers([
                  {
                    inputSeq: published.input.seq,
                    decisionId: published.decisionId,
                    ...(eventMentionIndex === undefined ? {} : { eventMentionIndex }),
                  },
                ]).length > 0
              )
            },
            registeredEventId: (members) =>
              store.events.confirmedEventIdsForMembers(members)[0] ?? null,
          }),
        )
      }
      store.synchronizeEvents()
      return { dedupe, repair, stories }
    }
    const processAvailable = async (limit: number, final = false) => {
      const currentContexts = contextFingerprints(store, metadataInputs)
      const changedSources = metadataInputs
        .filter((input) => previousContexts.get(input.seq) !== currentContexts.get(input.seq))
        .map((input) => input.sourceKey)
      previousContexts = currentContexts
      if (changedSources.length)
        store.stories.invalidateInputs(
          store.automation.invalidateSources([...new Set(changedSources)]),
        )
      // 已读条目在抓详情之前就退出队列：材料水合与可读性提取都不该为它们白跑一遍。
      const pendingBeforeRead = new Set(
        store.automation
          .processingInputs(trigger)
          .filter(
            (input) =>
              input.status === "pending" &&
              trigger.sourceKeys.includes(input.sourceKey) &&
              targetMatches(input) &&
              Date.parse(input.body.publishedAt) >= Date.parse(trigger.historySince) &&
              Date.parse(input.body.publishedAt) <= Date.parse(trigger.cutoffAt),
          )
          .map((input) => input.seq),
      )
      const readSettlement = settleReadStates(
        store,
        trigger.targets,
        queueInputs().map((input) => input.seq),
      )
      // 有退避和持久化次数上限；同一目标保留原 generation、发布版本和模型快照。
      if (!retriedFailures) {
        store.transaction(() => {
          for (const input of failedTargets()) store.processingState.retryAutomatically(input)
        })
        retriedFailures = true
      }
      readSkipped += readSettlement.skip.filter((seq) => pendingBeforeRead.has(seq)).length
      const hydrationInputs = store.automation
        .processingInputs(trigger)
        .filter(
          (input) =>
            trigger.sourceKeys.includes(input.sourceKey) &&
            targetMatches(input) &&
            input.status === "pending" &&
            !attempted.has(identity(input)) &&
            sourceReady(input.sourceKey) &&
            inputReadState(input, store.entry.bind(store)) === false &&
            Date.parse(input.body.publishedAt) >= Date.parse(trigger.historySince) &&
            Date.parse(input.body.publishedAt) <= Date.parse(trigger.cutoffAt),
        )
      // 水合与模型共用公平批次，第2位保留最早普通材料，不按最新发布时间反复挤掉积压。
      const batches = fairProcessingBatches(hydrationInputs).map((batch) =>
        batch.map((input) => input.seq),
      )
      if (!batches.length && final && !processedBatches) batches.push([])
      // 紧迫条目优先按小批补读并正式发布，不等待所有普通材料串行水合完成。
      for (const batch of batches.slice(
        0,
        Math.min(limit, MAX_PROCESSING_BATCHES_PER_RUN - processedBatches),
      )) {
        if (signal.aborted) break
        for (const seq of batch) {
          const input = store.automation.inputs([seq])[0]
          if (input) attempted.add(identity(input))
        }
        processedBatches++
        // reportPhase 已构建同一个进度投影，无需在无写入的相邻调用重复遍历。
        reportPhase("material")
        const hydrated = await hydrateMaterials(
          options,
          trigger.sourceKeys,
          trigger.historySince,
          trigger.cutoffAt,
          signal,
          batch,
        )
        material.complete += hydrated.complete
        material.missing += hydrated.missing
        material.failed += hydrated.failed
        const pendingInputs = store.automation.inputs(hydrated.inputSeqs)
        // 完整同文先本地分组；分类只分析代表，重复条目复用结果后仍逐条匹配自己的标签策略。
        reportPhase("exact")
        const exactDuplicates = new Map(
          prepareSemanticDedupe({
            store,
            exactOnly: true,
            pendingInputs,
            targets: pendingInputs,
            sourceKeys: trigger.sourceKeys,
            cutoffAt: trigger.cutoffAt,
          }).flatMap((plan) => plan.exact.map(({ hide, keep }) => [hide.seq, keep] as const)),
        )
        reportPhase("entries")
        const result = await (options.processEntries ?? runEntryProcessing)({
          store,
          aiConfig: options.aiConfig,
          runtimeDir: options.runtimeDir,
          sourceKeys: trigger.sourceKeys,
          inputSeqs: hydrated.inputSeqs,
          exactDuplicates,
          allowClassification:
            trigger.kind === "list_loaded" ||
            store.schedule.snapshot().config?.classification?.mode === "new_content",
          // 列表显式目标允许处理旧文；后台主动分类严格遵守首次入库水位。
          ...(trigger.kind === "list_loaded"
            ? {}
            : { classificationSince: store.schedule.snapshot().config?.classification?.enabledAt }),
          sharedAnalysis,
          historySince: trigger.historySince,
          cutoffAt: trigger.cutoffAt,
          signal,
          onProgress: (progress) => {
            const combined = mergeEntryResults(entries, progress)
            if (combined.metrics) {
              combined.metrics.readSkipped += readSkipped
              combined.metrics.budgetDeferred += sources.filter(
                (source) => source.coverage === "budget",
              ).length
            }
            reportPhase("entries", combined)
          },
        })
        entries = mergeEntryResults(entries, result)
        if (
          !signal.aborted &&
          (remainingSourceKeys.length ||
            queueInputs().some(
              (input) => input.status === "pending" && !attempted.has(identity(input)),
            ))
        ) {
          // 只推进本批目标，可复用同范围旧材料作比较；不为尚未发布或已读材料扩展付费。
          const publishedBatch = new Set(hydrated.inputSeqs)
          const targets = store.automation
            .inputs(hydrated.inputSeqs)
            .filter((input) => input.current && publishedBatch.has(input.seq))
            .map((input) => ({ sourceKey: input.sourceKey, itemId: input.itemId }))
          if (targets.length) {
            presentationPasses.push(await settlePresentation(targets))
            reportPhase("presentation", entries, mergePresentationResults(presentationPasses))
          }
        }
      }
    }
    // 每轮20页采集后立即处理一小批，完整覆盖继续推进，但不阻塞已取得的新材料。
    // 续采只包含尚未覆盖的来源，已失败的请求留待下轮，避免网络故障形成重试风暴。
    const membershipListKeys = referencedListKeys(store, metadataInputs)
    let sourceRounds = 0
    while (
      remainingSourceKeys.length &&
      !signal.aborted &&
      sourceRounds < MAX_SOURCE_ROUNDS_PER_RUN
    ) {
      sourceRounds++
      const previousKeys = remainingSourceKeys
      const before = new Map(
        previousKeys.map((key) => [key, JSON.stringify(store.sourceSync.state(key))]),
      )
      reportPhase("sources")
      const pageResults = await (options.acquire ?? acquireSources)(
        {
          store,
          reader: options.reader,
          state: store.sourceSync,
          inventory,
          sourceKeys: previousKeys,
          membershipListKeys,
          historySince: trigger.historySince,
          incremental: trigger.kind !== "manual" && !history,
          // 每个来源在本计划首次真正取得页时刷新头部；排在预算后的来源也不能沿用旧游标。
          refreshHeadSourceKeys: scanContinuation
            ? []
            : previousKeys.filter((key) => !sourceProgress.get(key)?.pages),
        },
        signal,
      )
      for (const source of pageResults) {
        const previous = sourceProgress.get(source.sourceKey)
        sourceProgress.set(source.sourceKey, {
          ...source,
          pages: (previous?.pages ?? 0) + source.pages,
          entries: (previous?.entries ?? 0) + source.entries,
        })
      }
      remainingSourceKeys = pageResults
        .filter((source) => source.coverage === "budget" || source.coverage === "pending")
        .map((source) => source.sourceKey)
      sources.splice(0, sources.length, ...sourceProgress.values(), ...xSources)
      reportPhase("sources")
      await processAvailable(1)
      // 游标和范围都没有推进时停止；异常分页实现不能令后台无限循环。
      if (
        remainingSourceKeys.length === previousKeys.length &&
        previousKeys.every((key) => before.get(key) === JSON.stringify(store.sourceSync.state(key)))
      )
        break
    }
    await processAvailable(MAX_PROCESSING_BATCHES_PER_RUN, true)
    const remainingTargets = queueInputs()
      .filter(
        (input) =>
          input.status === "pending" &&
          !attempted.has(identity(input)) &&
          sourceReady(input.sourceKey) &&
          inputReadState(input, store.entry.bind(store)) === false,
      )
      .map((input) => ({ sourceKey: input.sourceKey, itemId: input.itemId }))
    const next = !signal.aborted
      ? store.schedule.continueProcessing(trigger, remainingTargets, new Date())
      : null
    const nextSources = !signal.aborted
      ? store.schedule.continueSources(trigger, remainingSourceKeys, new Date())
      : null
    if (!history && !skipSources && !signal.aborted)
      store.schedule.reconcileHistory(
        foloSourceKeys.filter((key) =>
          store.sourceSync.needsHistory(key, trigger.historySince, new Date().toISOString()),
        ),
        new Date(),
      )
    // 未知读态不水合也不付费，保留待同步数量，避免把整轮报告成全部处理完成。
    const readUnknown = store.automation
      .processingInputs(trigger)
      .filter(
        (input) =>
          input.current &&
          input.status === "pending" &&
          trigger.sourceKeys.includes(input.sourceKey) &&
          targetMatches(input) &&
          Date.parse(input.body.publishedAt) >= Date.parse(trigger.historySince) &&
          Date.parse(input.body.publishedAt) <= Date.parse(trigger.cutoffAt) &&
          inputReadState(input, store.entry.bind(store)) === null,
      ).length
    entries.pending += readUnknown
    // 空批次仍可能含历史失败，不能把没有执行模型误报成全部处理成功。
    const reportedFailures = new Set(entries.failures.map((item) => item.inputSeq))
    for (const input of failedTargets())
      if (!reportedFailures.has(input.seq))
        entries.failures.push({
          inputSeq: input.seq,
          code: store.processingState.failure(input) ?? "processing_failed",
        })
    if (entries.metrics) entries.metrics.contextPending += readUnknown
    if (entries.metrics) {
      // 已读跳过与来源分页预算分别计数，不混入模型失败或噪声统计。
      entries.metrics.readSkipped += readSkipped
      entries.metrics.budgetDeferred += sources.filter(
        (source) => source.coverage === "budget",
      ).length
    }
    presentationPasses.push(await settlePresentation(trigger.targets))
    const { dedupe, repair, stories } = mergePresentationResults(presentationPasses)
    const failure =
      inventory.failure !== null ||
      repair.failures.length > 0 ||
      sources.some((source) => source.failure) ||
      material.failed > 0 ||
      entries.failures.length > 0 ||
      stories.some((story) => story.failures.length > 0)
    const pending =
      Boolean(next || nextSources) ||
      repair.pending.length > 0 ||
      sources.some((source) =>
        ["pending", "budget", "timestamp_boundary"].includes(source.coverage),
      ) ||
      entries.pending > 0 ||
      dedupe.pending > 0 ||
      stories.some((story) =>
        story.pending.some((item) =>
          ["material_too_large", "scope_unknown", "invalid_model_group"].includes(item.reason),
        ),
      )
    status = signal.aborted
      ? "cancelled"
      : failure
        ? "retry_wait"
        : material.missing > 0 || readUnknown > 0
          ? "needs_context"
          : pending
            ? "deferred_budget"
            : "succeeded"
    const finalProgress = runProgress()
    store.processingState.report(trigger.id, {
      inventory: {
        snapshot: inventory.snapshot,
        failure: inventory.failure,
        syncedAt: inventory.syncedAt,
      },
      sources,
      material,
      entries: { ...entries, pending: finalProgress.remaining },
      progress: finalProgress,
      continuation: next?.id ?? nextSources?.id ?? null,
      stories,
      repair,
      dedupe: { ...dedupe, sharedAnalysis: sharedAnalysis.dedupeCosts },
      finishedAt: new Date().toISOString(),
    })
    if (trigger.targets)
      store.schedule.refreshListSignatures(
        trigger.id,
        new Map(
          trigger.targets.map((target) => [
            JSON.stringify([target.sourceKey, target.itemId]),
            JSON.stringify([
              store.automation.current(target.sourceKey, target.itemId)?.contentVersion,
              store.automation.effective().releaseVersion,
            ]),
          ]),
        ),
      )
    store.schedule.finish(
      trigger.id,
      lease,
      status,
      new Date(),
      failure ? "processing_incomplete" : null,
    )
  } catch (error) {
    status = signal.aborted ? "cancelled" : "failed"
    store.schedule.finish(trigger.id, lease, status, new Date(), errorCode(error))
  }
  return { id: trigger.id, status }
}

async function hydrateMaterials(
  options: ProcessingWorkerOptions,
  sourceKeys: string[],
  historySince: string,
  cutoffAt: string,
  signal: AbortSignal,
  inputSeqs?: readonly number[],
) {
  const { store } = options
  const sources = new Map(store.sources().map((source) => [source.key, source]))
  const selected = new Set(sourceKeys)
  const inputs = store.automation.inputs(inputSeqs).filter(
    (input) =>
      selected.has(input.sourceKey) &&
      (inputSeqs === undefined || inputSeqs.includes(input.seq)) &&
      input.status === "pending" &&
      // 水合也只接受明确未读，未知读态留待来源同步后再处理。
      inputReadState(input, store.entry.bind(store)) === false &&
      Date.parse(input.body.publishedAt) >= Date.parse(historySince) &&
      Date.parse(input.body.publishedAt) <= Date.parse(cutoffAt),
  )
  // 显式批次保持上游顺序，不能在补正文后重新按紧迫程度覆盖普通项的保底位置。
  const orderedInputs = inputSeqs
    ? inputs.sort((left, right) => inputSeqs.indexOf(left.seq) - inputSeqs.indexOf(right.seq))
    : fairProcessingBatches(inputs).flat()
  const currentSeqs = new Set(orderedInputs.map((input) => input.seq))
  let complete = 0
  let missing = 0
  let failed = 0
  let reader: FoloReader | undefined
  for (const input of orderedInputs) {
    signal.throwIfAborted()
    // 待补材料允许下一轮有限重试；完整材料无需再次抓取。
    if (store.processingState.material(input) === "complete") continue
    const source = sources.get(input.sourceKey)
    if (!source) continue
    if (source.kind === "x_search") {
      const state = missingMaterialContext(input.body).length ? "missing" : "complete"
      store.processingState.setMaterial(input, state)
      if (state === "complete") complete++
      else missing++
      continue
    }
    try {
      reader ??= await options.reader()
      let entry = await reader.detail(source, input.body, { signal, includeLinkedMaterials: false })
      if (
        source.kind !== "inbox" &&
        (!sourceText(entry.content ?? "") || missingMaterialContext(entry).includes("text"))
      )
        entry.content = await reader.readability(entry.id)
      entry = await reader.hydrateLinkedMaterials(entry, signal)
      // 详情与正文提取完成后核验实际嵌入材料；只保存有正文依据的 complete。
      const inspection = inspectMaterialContext(entry)
      if (Object.keys(inspection.verified).length)
        entry.context = { ...entry.context, ...inspection.verified }
      store.saveEntry(entry)
      const current = store.automation.current(entry.sourceKey, entry.id)!
      currentSeqs.delete(input.seq)
      currentSeqs.add(current.seq)
      const state = missingMaterialContext(entry).length ? "missing" : "complete"
      store.processingState.setMaterial(current, state)
      if (current.seq !== input.seq) store.stories.invalidateInputs([input.seq])
      if (state === "complete") complete++
      else missing++
    } catch {
      store.processingState.setMaterial(input, "failed")
      failed++
    }
  }
  return { complete, missing, failed, inputSeqs: [...currentSeqs] }
}

// 各水合小批只处理自己的当前输入版本；累计调用/用量而不复算此前发布的条目。
function mergeEntryResults(
  left: EntryProcessingResult,
  right: EntryProcessingResult,
): EntryProcessingResult {
  const metrics = right.metrics
    ? { ...right.metrics }
    : left.metrics
      ? { ...left.metrics }
      : undefined
  if (metrics && left.metrics && right.metrics) {
    for (const key of Object.keys(metrics) as Array<keyof typeof metrics>)
      metrics[key] = left.metrics[key] + right.metrics[key]
  }
  return {
    completed: left.completed + right.completed,
    pending: left.pending + right.pending,
    failures: [...left.failures, ...right.failures],
    metrics,
    usage: {
      inputTokens: left.usage.inputTokens + right.usage.inputTokens,
      outputTokens: left.usage.outputTokens + right.usage.outputTokens,
      cachedInputTokens: left.usage.cachedInputTokens + right.usage.cachedInputTokens,
    },
  }
}

// 同来源/原始 feed 共用条件快照，不能为每篇已完成文章重复读取完整 List 成员表。
function contextFingerprints(
  store: Store,
  inputs: readonly {
    seq: number
    sourceKey: string
    body: Pick<SourceEntry, "feedId" | "feedKind">
  }[],
) {
  const cache = new Map<string, string>()
  return new Map(
    inputs.map((input) => {
      const key = JSON.stringify([input.sourceKey, input.body.feedId ?? null])
      let fingerprint = cache.get(key)
      if (!fingerprint) {
        const { metadata: _metadata, ...context } = store.sourceSync.contextFor(
          input.sourceKey,
          input.body,
        )
        fingerprint = JSON.stringify(context)
        cache.set(key, fingerprint)
      }
      return [input.seq, fingerprint] as const
    }),
  )
}

function referencedListKeys(store: Store, inputs: readonly { releaseVersion: number | null }[]) {
  const currentVersions = new Set(
    inputs
      .map((input) => input.releaseVersion)
      .filter((version): version is number => version !== null),
  )
  const latestVersion = store.automation.releases()[0]?.version
  if (latestVersion !== undefined) currentVersions.add(latestVersion)
  const ids = new Set<string>()
  const collect = (conditions: ConditionSet) => {
    if ("all" in conditions) return
    for (const group of conditions.anyOf)
      for (const condition of group.allOf)
        if (condition.field === "list_id") for (const id of condition.value) ids.add(`list/${id}`)
  }
  for (const version of currentVersions) {
    const ruleSet = store.automation.release(version)
    for (const rule of ruleSet?.rules ?? []) {
      collect(rule.when)
      for (const action of rule.actions)
        if (action.type === "ai_aggregate" || action.type === "ai_dedupe") collect(action.scope)
    }
  }
  return [...ids].sort()
}

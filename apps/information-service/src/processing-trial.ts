import { mkdir, mkdtemp, rm } from "node:fs/promises"

import {
  compileInstructions,
  legacyProcessingRules,
  matchConditions,
  requiredSemanticTagIds,
  ruleInputFor,
  ruleSetSchema,
  ruleUsesAI,
} from "@follow/information-core"
import { join } from "pathe"
import { z } from "zod"

import type { AIConfigStore } from "./ai-config"
import { aiEndpointFingerprint } from "./ai-config"
import { aiReasoningEffort } from "./ai-reasoning"
import { runCodexJson } from "./codex"
import {
  allSemanticRulesUseDecisions,
  DECISIONS_CANONICAL_MODEL,
  DECISIONS_VERSION,
  decisionsSettings,
  defaultDecisionsSettings,
} from "./decisions-config"
import type { requestDecisions } from "./openrouter-decisions"
import { processLongEntry } from "./processing-chunks"
import { processingRuleInput } from "./processing-context"
import type { ProcessingDecision } from "./processing-decision"
import { classifyWithDecisions, decisionsOnlyEligible } from "./processing-decisions"
import {
  resolvedPolicy,
  resolvedStatus,
  runSingleEntryModel,
  sourceRole,
} from "./processing-engine"
import { inputReadState } from "./processing-read-state"
import { attachRuleDecisions } from "./processing-rule-decisions"
import {
  createSemanticProfile,
  projectSemanticDecision,
  semanticAnalysisInstructions,
} from "./processing-semantic-decision"
import { applySemanticTransforms } from "./processing-semantic-transform"
import { sourceText } from "./service"
import type { Store } from "./store"
import { attachXDimMatches, isXDimRule } from "./x-dim-matches"

const requestSchema = z
  .object({
    sourceKey: z.string().min(1),
    entryId: z.string().min(1),
    config: ruleSetSchema,
  })
  .strict()

export class ProcessingTrialError extends Error {
  constructor(
    public readonly code:
      | "invalid_target"
      | "target_read"
      | "read_state_unknown"
      | "material_missing"
      | "stale_target"
      | "trial_busy"
      | "chunk_output_too_large",
  ) {
    super(code)
  }
}

function displayResult(
  decision: Pick<
    ProcessingDecision,
    "title" | "summary" | "status" | "reason" | "policy" | "facts" | "xDimMatches"
  >,
) {
  const { title, summary, status, reason, policy, facts } = decision
  return {
    title,
    summary,
    status,
    reason,
    policy,
    facts,
    ...(decision.xDimMatches && { xDimMatches: decision.xDimMatches }),
  }
}

// 试运行复用正式模型、分块、引用及策略解析；只写用量账本，不修改规则、队列或已发布结果。
export class ProcessingTrial {
  private running = false
  constructor(
    private readonly options: {
      store: Store
      aiConfig: AIConfigStore
      runtimeDir: string
      execute?: typeof runCodexJson
      decisionsExecute?: typeof requestDecisions
    },
  ) {}

  async run(body: unknown, signal: AbortSignal) {
    const request = requestSchema.parse(body)
    const { store } = this.options
    const ownerId = store.ownerId
    const enabledActions = request.config.rules
      .filter((rule) => rule.enabled)
      .flatMap((rule) => rule.actions)
    if (
      request.config.rules.some((rule) =>
        rule.actions.some((action) => action.type === "group_entries"),
      )
    ) {
      if (
        !request.config.rules.some(isXDimRule) &&
        enabledActions.every(
          (action) => action.type === "group_entries" || !ruleUsesAI({ actions: [action] }),
        )
      ) {
        const source = store.sources().find((item) => item.key === request.sourceKey)
        const original = store.contentRoundups.previewSample(request.sourceKey, request.entryId)
        if (!ownerId || request.config.ownerId !== ownerId || !source || !original)
          throw new ProcessingTrialError("invalid_target")
        const groups = store.contentRoundups.preview(
          request.sourceKey,
          request.entryId,
          request.config.rules,
        )
        // 汇总试运行展示当前轻量材料能组成的卡片；即使尚无标签也不唤醒正文模型。
        const result = (cards: typeof groups) => ({
          title: original.title,
          summary: cards
            .map((card) =>
              [card.title, ...card.sources.slice(0, 50).map((member) => member.title)].join("\n"),
            )
            .join("\n\n"),
          status: cards.length ? ("hide" as const) : ("keep" as const),
          reason: cards.length
            ? "原文确认加入事件汇总后，将在主时间线隐藏并标为已读"
            : "当前规则范围内尚无已确认的同事件资料",
          facts: [],
          policy: {},
        })
        const active = store.automation.effective()
        const before =
          active.config &&
          store.contentRoundups.preview(request.sourceKey, request.entryId, active.config.rules)
        return {
          entryId: request.entryId,
          sourceKey: request.sourceKey,
          original,
          before: before?.length ? result(before) : null,
          beforeReleaseVersion: active.releaseVersion,
          after: result(groups),
          model: "本地主题标签",
          usage: null,
          aggregation: [],
        }
      }
      // 混合试运行里的其他动作沿用原执行器，轻量汇总从模型指令和候选范围中移除。
      request.config = {
        ...request.config,
        rules: request.config.rules.flatMap((rule) => {
          const actions = rule.actions.filter((action) => action.type !== "group_entries")
          return actions.length ? [{ ...rule, actions }] : []
        }),
      }
    }
    // 内容引擎独立运行，单条试跑按与正式领取一致的规则集选择模型。
    request.config = legacyProcessingRules(request.config)
    const input = store.automation.current(request.sourceKey, request.entryId)
    if (
      !ownerId ||
      request.config.ownerId !== ownerId ||
      !input ||
      !store.sources().some((source) => source.key === request.sourceKey)
    )
      throw new ProcessingTrialError("invalid_target")
    // 试运行也是付费模型调用，当前已读或未知状态必须明确拒绝，不能假报成功。
    const read = inputReadState(input, store.entry.bind(store))
    if (read !== false)
      throw new ProcessingTrialError(read === true ? "target_read" : "read_state_unknown")
    const text = sourceText(input.body.content ?? "")
    if (
      !text ||
      store.processingState.material(input) !== "complete" ||
      store.stories.isMaterialWithdrawn(input.seq)
    )
      throw new ProcessingTrialError("material_missing")
    if (this.running) throw new ProcessingTrialError("trial_busy")
    this.running = true
    let temporary: string | undefined
    try {
      const entry = store.entry(request.sourceKey, request.entryId) ?? input.body
      const context = processingRuleInput(store, request.sourceKey, entry, text, true)
      const metadataVersion = store.subscriptionTags.snapshot().revision
      const instructions = compileInstructions(request.config, context)
      // 常规单条试跑只点读当前结果，聚合预览确需候选时再读取候选集。
      const before = store.processingState.published([input.seq])[0]
      // 在模型调用前冻结有效决定身份，避免等待期间换入新决定。
      const validSeqs = new Set(
        [...store.processingState.publishedDiagnosticSummaries()].map((item) => item.seq),
      )
      const pointers = store.processingState
        .publishedPointers()
        .filter((item) => validSeqs.has(item.seq))
      const published = {
        *[Symbol.iterator]() {
          for (let offset = 0; offset < pointers.length; offset += 32) {
            const batch = pointers.slice(offset, offset + 32)
            const decisions = store.processingState.published(batch.map((item) => item.seq))
            const actual = new Map(decisions.map((item) => [item.input.seq, item]))
            for (const pointer of batch) {
              const item = actual.get(pointer.seq)
              if (!item || item.decisionId !== pointer.decisionId)
                throw new ProcessingTrialError("stale_target")
              yield item
            }
          }
        },
      }
      const ai = await this.options.aiConfig.read()
      const settings = ai.decisions ? decisionsSettings(ai.decisions) : defaultDecisionsSettings
      const pureDecisions =
        request.config.rules.some((rule) => rule.decisionModel !== undefined) &&
        allSemanticRulesUseDecisions(request.config, context, settings) &&
        decisionsOnlyEligible(request.config, context)
      const qianwen = pureDecisions ? undefined : await this.options.aiConfig.execution(ai)
      const recordDecisions = (audit: Parameters<Store["processingState"]["recordDecisions"]>[0]) =>
        store.processingState.recordDecisions({ ...audit, purpose: "preview" })
      const execute: typeof runCodexJson = (request) =>
        (this.options.execute ?? runCodexJson)({
          ...request,
          purpose: "preview",
          runtimeDir: this.options.runtimeDir,
        })
      const common = {
        entryId: input.itemId,
        text,
        instructions: semanticAnalysisInstructions(instructions),
        sourceRole: sourceRole(store, context.source_id),
        historySince: store.schedule.snapshot().config?.historySince ?? input.body.publishedAt,
        model: ai.model,
        endpointFingerprint: aiEndpointFingerprint(ai),
        reasoningEffort: aiReasoningEffort(ai),
        runtimeDir: this.options.runtimeDir,
        signal,
        qianwen,
        execute,
      }
      // 长文试运行的分块缓存单独存放，结束后删除，不覆盖正式执行的缓存。
      if (text.length > 60_000) {
        await mkdir(this.options.runtimeDir, { recursive: true, mode: 0o700 })
        temporary = await mkdtemp(join(this.options.runtimeDir, "trial-"))
      }
      const response = pureDecisions
        ? await (async () => {
            const response = await classifyWithDecisions({
              target: input,
              text,
              tagIds: requiredSemanticTagIds(request.config, context),
              settings: { ...settings, classificationEnabled: true },
              config: ai.decisions ? { ...ai.decisions, classificationEnabled: true } : undefined,
              budgetAllowed: true,
              signal,
              execute: this.options.decisionsExecute,
              ruleIds: request.config.rules.filter((rule) => rule.enabled).map((rule) => rule.id),
              record: recordDecisions,
            })
            return {
              output: response.output,
              semanticEvidence: response.evidence,
              durationMs: response.audit.durationMs,
              usage: response.audit.usage
                ? {
                    inputTokens: response.audit.usage.input_tokens,
                    outputTokens: response.audit.usage.output_tokens,
                    cachedInputTokens: 0,
                  }
                : null,
            }
          })()
        : temporary
          ? await processLongEntry({ ...common, runtimeDir: temporary, provider: ai.provider })
          : await runSingleEntryModel(common)
      if ("status" in response && response.status === "pending")
        throw new ProcessingTrialError(response.reason)
      const output = response.output
      let decision: ProcessingDecision = {
        schemaVersion: instructions.semanticTagIds.length ? 2 : 1,
        fingerprint: `trial:${input.seq}:${input.generation}`,
        provider: ai.provider,
        model: ai.model,
        generatedAt: new Date().toISOString(),
        durationMs: "durationMs" in response ? response.durationMs : 0,
        usage: response.usage,
        status: resolvedStatus(instructions, output),
        policy: resolvedPolicy(instructions, output, text.length > 60_000),
        title: output.title,
        summary: output.summary,
        reason: output.reason,
        labels: output.labels,
        sourceRole: common.sourceRole,
        context,
        facts: output.facts,
        semantic: output,
        semanticProfile: createSemanticProfile({
          contentVersion: input.contentVersion,
          text,
          output,
          evidence: response.semanticEvidence ?? {},
          coverage: "semanticCoverage" in response ? response.semanticCoverage : undefined,
        }),
        reused: false,
        ...(pureDecisions
          ? {
              classification: {
                kind: "openrouter-decisions" as const,
                mode: settings.mode,
                model: DECISIONS_CANONICAL_MODEL,
                protocolVersion: DECISIONS_VERSION,
              },
            }
          : {}),
      }
      const ruleCache = new Map<string, ProcessingDecision>()
      let additionalUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
      decision = await attachRuleDecisions({
        target: input,
        decision,
        config: request.config,
        settings,
        text,
        signal,
        readConfig: async () => (await this.options.aiConfig.read()).decisions,
        execute: this.options.decisionsExecute,
        budgetAllowed: () => true,
        store: {
          cache: (key) => ruleCache.get(key) ?? null,
          saveCache: (value) => {
            ruleCache.set(value.fingerprint, value)
          },
          recordDecisions,
        },
        record: (audit) => {
          recordDecisions(audit)
          if (audit.attempted && audit.usage)
            additionalUsage = {
              inputTokens: additionalUsage.inputTokens + audit.usage.input_tokens,
              outputTokens: additionalUsage.outputTokens + audit.usage.output_tokens,
              cachedInputTokens: 0,
            }
        },
      })
      if (additionalUsage.inputTokens || additionalUsage.outputTokens)
        decision.usage = {
          inputTokens: (decision.usage?.inputTokens ?? 0) + additionalUsage.inputTokens,
          outputTokens: (decision.usage?.outputTokens ?? 0) + additionalUsage.outputTokens,
          cachedInputTokens: decision.usage?.cachedInputTokens ?? 0,
        }
      if (decision.semanticProfile) {
        const assessments = decision.semanticProfile.assessments
        // 后置变换只用本次试运行内存缓存，不能写入正式模型缓存或发布语义档案。
        const cache = new Map<string, ProcessingDecision>()
        const transformed = await applySemanticTransforms({
          store: {
            processingState: {
              cache: (key) => cache.get(key) ?? null,
              saveCache: (value) => {
                cache.set(value.fingerprint, value)
              },
            },
          },
          config: request.config,
          context: decision.context,
          assessments,
          instructions,
          decision,
          runModel: async (postInstructions) => {
            if (temporary) {
              const transformedResponse = await processLongEntry({
                ...common,
                instructions: semanticAnalysisInstructions(postInstructions),
                runtimeDir: temporary,
                provider: ai.provider,
              })
              if (transformedResponse.status === "pending")
                throw new ProcessingTrialError(transformedResponse.reason)
              return {
                output: transformedResponse.output,
                usage: transformedResponse.usage,
                durationMs: 0,
              }
            }
            return runSingleEntryModel({
              ...common,
              instructions: postInstructions,
              semanticAssessments: assessments,
            })
          },
        })
        decision = projectSemanticDecision(
          transformed.decision,
          request.config,
          decision.context,
          assessments,
        )
        // 长文仍保留原文阅读，不把试运行综合产物变成替代正文。
        if (temporary) decision.policy.rewrite = "deny"
      }
      // 试跑使用编辑中的规则版本，只返回展示结论，不写入正式决定或标签。
      decision = await attachXDimMatches({
        config: request.config,
        decision,
        entry: input.body,
        purpose: "preview",
        sharedReading: (entry) => store.contentTags.sharedReading(entry),
        text,
        aiConfig: this.options.aiConfig,
        runtimeDir: this.options.runtimeDir,
        signal,
      })
      const current = store.automation.current(request.sourceKey, request.entryId)
      // 模型返回前账号、正文或标签已变化时丢弃结果，不能展示旧授权范围的试运行。
      if (
        signal.aborted ||
        store.ownerId !== ownerId ||
        current?.seq !== input.seq ||
        store.stories.isMaterialWithdrawn(input.seq) ||
        store.subscriptionTags.snapshot().revision !== metadataVersion
      )
        throw new ProcessingTrialError("stale_target")
      const after = displayResult(decision)
      const evaluated = decision.semanticProfile
        ? compileInstructions(request.config, decision.context)
        : instructions
      const needsCandidates =
        after.policy.aggregation !== "deny" &&
        evaluated.aggregates.some(
          (rule) =>
            matchConditions(rule.scope, ruleInputFor(rule.ruleId, decision.context)).state ===
            "match",
        )
      // 每条聚合规则重复遍历小批候选，只保留展示所需的前 50 项。
      const aggregation = evaluated.aggregates.map((rule) => {
        let count = 0
        const candidates: Array<{
          inputSeq: number
          title: string
          sourceKey: string
          entryId: string
        }> = []
        if (
          needsCandidates &&
          after.policy.aggregation !== "deny" &&
          matchConditions(rule.scope, ruleInputFor(rule.ruleId, decision.context)).state === "match"
        ) {
          for (const item of published) {
            if (
              item.input.seq === input.seq ||
              inputReadState(item.input, store.entry.bind(store)) !== false ||
              item.decision.policy.aggregation === "deny" ||
              item.decision.status === "needs_context" ||
              store.stories.isMaterialWithdrawn(item.input.seq) ||
              matchConditions(rule.scope, ruleInputFor(rule.ruleId, item.decision.context))
                .state !== "match"
            )
              continue
            count++
            if (candidates.length < 50)
              candidates.push({
                inputSeq: item.input.seq,
                title: item.decision.title,
                sourceKey: item.input.sourceKey,
                entryId: item.input.itemId,
              })
          }
        }
        return { ruleId: rule.ruleId, mode: rule.mode, count, candidates }
      })
      return {
        entryId: input.itemId,
        sourceKey: input.sourceKey,
        original: { title: input.body.title ?? input.itemId, text },
        before: before ? displayResult(before.decision) : null,
        beforeReleaseVersion: before?.input.releaseVersion ?? null,
        after,
        model: decision.classification?.model ?? ai.model,
        usage: decision.usage,
        aggregation,
      }
    } finally {
      this.running = false
      if (temporary) await rm(temporary, { recursive: true, force: true })
    }
  }
}

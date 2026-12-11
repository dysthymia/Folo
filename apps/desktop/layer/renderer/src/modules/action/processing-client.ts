import type { AttentionSettings, AutomationRule, RuleSet } from "@follow/information-core"
import {
  conditionSchema,
  conditionSetSchema,
  presentationPolicySchema,
  ruleSchema,
  ruleSetSchema,
  scheduleScopeSchema,
  xDimMatchSchema,
} from "@follow/information-core"
import { z } from "zod"

import {
  LocalInformationReadError,
  tryLocalInformationRead,
} from "../information/local-read-access"
import {
  InformationReleaseMismatch,
  informationRequestInit,
  verifyInformationRelease,
} from "../information/request-init"
import { informationSnapshotSchema } from "../information/snapshot"

const isoDateTime = z.iso.datetime({ offset: true })
const revisionSchema = z.number().int().nonnegative()
const positiveIntegerSchema = z.number().int().positive()
const identifierSchema = z.string().min(1).max(200)

export const processingDraftSchema = z
  .object({
    revision: revisionSchema,
    config: ruleSetSchema,
  })
  .strict()

const releaseScopeSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("future") }).strict(),
  z.object({ mode: z.literal("recent"), since: isoDateTime }).strict(),
  z
    .object({
      mode: z.literal("selected"),
      inputIds: z.array(positiveIntegerSchema).min(1).max(10_000),
    })
    .strict(),
])

export const processingReleaseWireSchema = z
  .object({
    version: positiveIntegerSchema,
    draftRevision: revisionSchema,
    activationSeq: revisionSchema,
    scope: releaseScopeSchema,
    targetInputIds: z.array(positiveIntegerSchema),
    createdAt: isoDateTime,
  })
  .strict()

export const processingReleaseImpactSchema = z
  .object({
    newAssignments: revisionSchema,
    recalculated: revisionSchema,
    queuedUnchanged: revisionSchema,
    historicalUnchanged: revisionSchema,
  })
  .strict()

export const processingReleasePreviewSchema = z
  .object({
    scope: releaseScopeSchema,
    targetInputIds: z.array(positiveIntegerSchema),
    impact: processingReleaseImpactSchema,
  })
  .strict()

export const processingReleaseDetailSchema = z
  .object({ release: processingReleaseWireSchema, config: ruleSetSchema })
  .strict()

const releaseResultSchema = processingReleaseWireSchema.transform(
  ({ version, targetInputIds }) => ({
    version,
    targetInputIds,
  }),
)

const tagSnapshotWireSchema = z
  .object({
    formatVersion: z.literal(1),
    revision: revisionSchema,
    tags: z.array(
      z
        .object({
          id: z.string().uuid(),
          name: z.string().min(1).max(100),
          createdAt: isoDateTime,
          updatedAt: isoDateTime,
        })
        .strict(),
    ),
  })
  .strict()

const tagSnapshotSchema = tagSnapshotWireSchema

const editorItemSchema = informationSnapshotSchema.shape.items.element.strict()
const listMembershipSchema = z
  .object({
    listKey: z.string().min(1),
    ownerId: z.string().min(1).nullable().optional(),
    feedIds: z.array(z.string().min(1)),
    complete: z.boolean(),
    status: z.enum(["complete", "unknown"]),
    revision: z.number().int().nonnegative(),
    syncedAt: z.string().datetime().nullable(),
  })
  .strict()

export const processingEditorSchema = processingDraftSchema
  .extend({
    // 只读来源沿用快照协议，额外元数据不应让整个规则列表加载失败。
    sources: informationSnapshotSchema.shape.sources,
    sourceInventoryKnown: z.boolean().optional(),
    items: z.array(editorItemSchema),
    releases: z.array(processingReleaseWireSchema),
    capabilities: z.object({ automaticProcessing: z.boolean() }).strict(),
    subscriptionTags: tagSnapshotSchema,
    sourceTags: z.array(
      z.object({ sourceKey: z.string().min(1), tagIds: z.array(z.string().min(1)) }).strict(),
    ),
    listMemberships: z.array(listMembershipSchema),
  })
  .strict()

const nullableText = z.string().nullable().optional()
const ruleInputSchema = z
  .object({
    source_id: z.string().nullable(),
    contextId: z.string().min(1),
    title: nullableText,
    category: nullableText,
    site_url: nullableText,
    feed_url: nullableText,
    entry_title: nullableText,
    entry_content: nullableText,
    entry_url: nullableText,
    entry_author: nullableText,
    language: nullableText,
    platform: nullableText,
    content_completeness: nullableText,
    view: z.number().int().nonnegative().nullable().optional(),
    category_ref: z
      .object({ view: z.number().int().nonnegative(), name: identifierSchema })
      .strict()
      .nullable()
      .optional(),
    subscription_tag: z.array(z.string()).nullable().optional(),
    list_id: z.record(z.string(), z.boolean().nullable()).nullable().optional(),
    read: z.boolean().nullable().optional(),
    collected: z.boolean().nullable().optional(),
    entry_media_length: z.number().nonnegative().nullable().optional(),
    entry_attachments_duration: z.number().nonnegative().nullable().optional(),
    visible_length: z.number().int().nonnegative().nullable().optional(),
    updated_at: nullableText,
  })
  .strict()

const matchStateSchema = z.enum(["match", "no_match", "unknown"])
const presetRefSchema = z.object({ id: identifierSchema, version: positiveIntegerSchema }).strict()
const aggregateSchema = z
  .object({
    ruleId: identifierSchema,
    version: positiveIntegerSchema,
    order: revisionSchema,
    type: z.literal("ai_aggregate"),
    createPrompt: z.string().min(1).max(30_000),
    updatePrompt: z.string().max(30_000),
    scope: conditionSetSchema,
    mode: z.enum(["same_event", "topic"]),
    presets: z
      .object({ create: presetRefSchema.optional(), update: presetRefSchema.optional() })
      .strict()
      .optional(),
  })
  .strict()

const dedupeSchema = z
  .object({
    ruleId: identifierSchema,
    version: positiveIntegerSchema,
    order: revisionSchema,
    scope: conditionSetSchema,
  })
  .strict()

export const processingPreviewWireSchema = z
  .object({
    entryId: z.string().min(1),
    sourceKey: z.string().min(1),
    material: z.enum(["source_text", "missing"]),
    input: ruleInputSchema,
    metadataVersion: revisionSchema,
    global: z
      .object({
        markdown: z.string(),
        attention: ruleSetSchema.shape.global.shape.attention,
        version: positiveIntegerSchema,
        preset: presetRefSchema.optional(),
      })
      .strict(),
    matched: z.array(ruleSchema),
    pendingRuleIds: z.array(identifierSchema),
    matches: z.array(
      z
        .object({
          ruleId: identifierSchema,
          state: matchStateSchema,
          groups: z.array(
            z.array(z.object({ condition: conditionSchema, state: matchStateSchema }).strict()),
          ),
        })
        .strict(),
    ),
    policy: presentationPolicySchema,
    display: z
      .object({
        language: z.string().optional(),
        summaryMaxGraphemes: positiveIntegerSchema.optional(),
      })
      .strict(),
    resolvedBy: z.record(z.string(), identifierSchema),
    shadowed: z.array(
      z
        .object({ field: z.string(), ruleId: identifierSchema, winnerRuleId: identifierSchema })
        .strict(),
    ),
    blocksFinalPresentation: z.boolean(),
    transformations: z.array(
      z
        .object({
          ruleId: identifierSchema,
          version: positiveIntegerSchema,
          order: revisionSchema,
          prompt: z.string(),
        })
        .strict(),
    ),
    aggregates: z.array(aggregateSchema),
    dedupes: z.array(dedupeSchema),
  })
  .strict()

const previewSchema = processingPreviewWireSchema

const trialResultSchema = z
  .object({
    title: z.string(),
    summary: z.string(),
    reason: z.string(),
    status: z.enum(["keep", "hide", "needs_context"]),
    xDimMatches: z.array(xDimMatchSchema).optional(),
    policy: presentationPolicySchema,
    facts: z.array(
      z
        .object({
          text: z.string(),
          quote: z.string(),
          kind: z.enum(["fact", "source_claim", "inference"]),
        })
        .strict(),
    ),
  })
  .strict()
export const processingTrialSchema = z
  .object({
    entryId: z.string(),
    sourceKey: z.string(),
    original: z.object({ title: z.string(), text: z.string() }).strict(),
    before: trialResultSchema.nullable(),
    beforeReleaseVersion: z.number().int().positive().nullable(),
    after: trialResultSchema,
    model: z.string(),
    usage: z
      .object({ inputTokens: z.number(), outputTokens: z.number(), cachedInputTokens: z.number() })
      .strict()
      .nullable(),
    aggregation: z.array(
      z
        .object({
          ruleId: z.string(),
          mode: z.enum(["same_event", "topic"]),
          count: z.number().int().nonnegative(),
          candidates: z.array(
            z
              .object({
                inputSeq: z.number().int().positive(),
                title: z.string(),
                sourceKey: z.string(),
                entryId: z.string(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict()
export type ProcessingTrialResult = z.infer<typeof processingTrialSchema>

const scheduleConfigSchema = z
  .object({
    scope: scheduleScopeSchema,
    // 规则自动选源允许暂时零匹配；不能因此伪造一个来源或扩大为全部订阅。
    sourceKeys: z.array(z.string().min(1).max(300)).max(10_000),
    historySince: isoDateTime,
    timeZone: z.string().min(1).max(100),
    enabled: z.boolean(),
    // 旧服务尚无该字段时，列表触发按新版默认开启解释。
    runOnListLoad: z.boolean().optional(),
    // 主动分类水位由服务端保存，客户端编辑其它计划字段时必须原样保留。
    classification: z
      .object({ mode: z.enum(["new_content", "list_loaded"]), enabledAt: isoDateTime })
      .strict()
      .optional(),
    times: z
      .array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u))
      .min(1)
      .max(10),
    pollIntervalMinutes: z.number().int().min(5).max(1440).nullable(),
    readyBy: z
      .object({ leadMinutes: z.number().int().min(1).max(720) })
      .strict()
      .nullable(),
  })
  .strict()
const scheduleSchema = z
  .object({
    revision: revisionSchema,
    config: scheduleConfigSchema.nullable(),
  })
  .strict()

export const effectiveProcessingSchema = processingEditorSchema
  .pick({
    revision: true,
    sources: true,
    sourceInventoryKnown: true,
    subscriptionTags: true,
    sourceTags: true,
    listMemberships: true,
  })
  .extend({ config: ruleSetSchema.nullable(), releaseVersion: positiveIntegerSchema.nullable() })
  .strict()

// 单条保存由服务端原子发布，响应中的草稿与实际生效配置分别保留。
const ruleActivationSchema = processingDraftSchema
  .extend({
    effectiveConfig: ruleSetSchema,
    release: processingReleaseWireSchema,
    schedule: scheduleSchema,
  })
  .strict()
export type EffectiveProcessing = z.infer<typeof effectiveProcessingSchema>
export type RuleActivation = z.infer<typeof ruleActivationSchema>

const ruleUpgradeSchema = z
  .object({
    required: z.boolean(),
    expectedRevision: revisionSchema,
    expectedScheduleRevision: revisionSchema,
    affectedRules: z.array(z.object({ id: identifierSchema, name: z.string() }).strict()),
    sourceCount: revisionSchema,
    supported: z.boolean(),
    reason: z.string().optional(),
  })
  .strict()
export type RuleUpgrade = z.infer<typeof ruleUpgradeSchema>

// 首屏共用一次账号核验，草稿、生效状态和迁移检查来自同一份本地快照。
const automationEditorSchema = z
  .object({
    editor: processingEditorSchema,
    effective: effectiveProcessingSchema,
    upgrade: ruleUpgradeSchema,
  })
  .strict()

// 概览来自服务端实际发布配置和输入状态，不按模板草稿推断处理范围。
export const automationStatusSchema = z
  .object({
    sourceInventory: z
      .object({ available: revisionSchema, covered: revisionSchema, unknown: revisionSchema })
      .strict(),
    counts: z
      .object({
        processed: revisionSchema,
        pending: revisionSchema,
        needsContext: revisionSchema,
        uncovered: revisionSchema,
      })
      .strict(),
    nextRunAt: z.string().nullable(),
    timeZone: z.string().optional(),
    nextScheduledStartLocal: z.string().nullable().optional(),
    nextPollAt: isoDateTime.nullable().optional(),
    scheduleEnabled: z.boolean(),
    rules: z.array(
      z
        .object({
          ruleId: identifierSchema,
          sourceKeys: z.array(z.string()),
          unknownSourceKeys: z.array(z.string()),
          processed: revisionSchema,
          lastProcessedAt: isoDateTime.nullable(),
        })
        .strict(),
    ),
  })
  .strict()
export type AutomationStatus = z.infer<typeof automationStatusSchema>
const processingModelSettingsSchema = z
  .object({
    provider: z.enum(["qianwen", "codex", "openai-compatible", "openai-api"]),
    model: z.string().min(1),
    hasApiKey: z.boolean(),
    openaiApiPreset: z
      .object({
        model: z.string(),
        reasoningEffort: z
          .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
          .optional(),
        hasApiKey: z.boolean(),
      })
      .optional(),
    codexPreset: z
      .object({
        model: z.string(),
        reasoningEffort: z
          .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
          .optional(),
      })
      .optional(),
    baseUrl: z.string().optional(),
    // 旧配置未保存强度时仍用 low；强度只属于 Codex 模型的执行配置。
    reasoningEffort: z
      .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
      .optional(),
  })
  .strict()
export type ProcessingModelSettings = z.infer<typeof processingModelSettingsSchema>
const decisionsSettingsSchema = z
  .object({
    enabled: z.boolean(),
    classificationEnabled: z.boolean().default(true),
    mode: z.enum(["observe", "apply"]),
    // 与后端一致，支持 85% 的用户门槛。
    threshold: z.number().min(0.85).max(0.999),
    maxInputChars: z.number().int().min(500).max(60_000),
    maxRequestsPerRun: z.number().int().min(1).max(100),
    dedupeObservation: z
      .object({
        enabled: z.boolean(),
        mode: z.enum(["observe", "apply"]).default("observe"),
        maxPairsPerTrigger: z.number().int().min(1).max(24),
        // 保留后端显式开关，保存其他设置时不能丢掉复核选择。
        generationFallback: z.boolean().optional(),
      })
      .default({ enabled: false, mode: "observe", maxPairsPerTrigger: 8 }),
    hasApiKey: z.boolean(),
    model: z.string(),
    endpoint: z.string(),
  })
  .strict()
export type ProcessingDecisionsSettings = z.infer<typeof decisionsSettingsSchema>
const decisionsAuditSchema = z.object({
  dedupeRecords: z
    .array(
      z.object({
        evidenceKey: z.string(),
        pairKey: z.string(),
        reusedByRuleIds: z.array(z.string()).optional(),
        ruleId: z.string(),
        triggerId: z.string().nullable(),
        inputs: z.array(
          z.object({
            seq: z.number(),
            generation: z.number(),
            contentVersion: z.string(),
            itemId: z.string(),
          }),
        ),
        protocolVersion: z.number(),
        threshold: z.number(),
        attempted: z.boolean(),
        status: z.enum(["pending", "decided", "uncertain", "skipped", "error"]),
        code: z.string().nullable(),
        model: z.string().nullable(),
        provider: z.string().nullable(),
        comparison: z.enum(["agree", "disagree", "unavailable"]),
        mode: z.enum(["observe", "apply"]).default("observe"),
        assessment: z
          .object({
            coverage: z.enum([
              "equivalent",
              "first_contains_second",
              "second_contains_first",
              "different",
              "uncertain",
            ]),
            confidence: z.number().nullable(),
          })
          .nullable(),
        reference: z
          .object({
            model: z.string(),
            provider: z.string(),
            evaluation: z.object({
              duplicate: z.boolean(),
              confidence: z.number(),
              verdict: z.string().optional(),
              status: z.string().optional(),
            }),
          })
          .nullable(),
        answers: z.record(z.string(), z.unknown()).nullable(),
        usage: z
          .object({
            input_tokens: z.number(),
            output_tokens: z.number(),
            cost: z.number().nullable().optional(),
          })
          .nullable(),
      }),
    )
    .default([]),
  records: z.array(
    z.object({
      inputSeq: z.number(),
      purpose: z.enum(["processing", "preview"]).optional(),
      contentVersion: z.string(),
      generation: z.number(),
      attempted: z.boolean(),
      status: z.enum(["success", "retained"]),
      code: z.string().nullable(),
      model: z.string().nullable(),
      provider: z.string().nullable(),
      tagIds: z.array(z.string()),
      ruleIds: z.array(z.string()).optional(),
      fingerprint: z.string().optional(),
      answers: z.record(z.string(), z.unknown()).nullable(),
      usage: z
        .object({
          input_tokens: z.number(),
          output_tokens: z.number(),
          cost: z.number().nullable().optional(),
        })
        .nullable(),
    }),
  ),
})
export type ProcessingReasoningEffort = NonNullable<ProcessingModelSettings["reasoningEffort"]>

// 模型目录只接收公开能力字段，不向浏览器传递 CLI 配置或认证信息。
const processingModelCatalogSchema = z
  .object({
    models: z.array(
      z
        .object({
          id: z.string().min(1),
          displayName: z.string().min(1),
          description: z.string(),
          reasoningEfforts: z.array(z.string()),
          defaultReasoningEffort: z.string().nullable(),
        })
        .strict(),
    ),
    source: z.enum(["rpc", "cache"]),
    fetchedAt: z.string().nullable(),
    stale: z.boolean(),
    available: z.boolean(),
    error: z.string().optional(),
  })
  .strict()
export type ProcessingModelCatalog = z.infer<typeof processingModelCatalogSchema>

export const processingRunSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(["scheduled", "catchup", "poll", "manual", "list_loaded"]),
    dedupeKey: z.string().min(1),
    configRevision: revisionSchema,
    sourceKeys: z.array(z.string().min(1)),
    historySince: isoDateTime,
    timeZone: z.string().min(1),
    scheduledFor: z.string().min(1).nullable(),
    cutoffAt: isoDateTime,
    status: z.enum([
      "pending",
      "running",
      "succeeded",
      "retry_wait",
      "needs_context",
      "deferred_budget",
      "failed",
      "cancelled",
    ]),
    leaseToken: z.string().min(1).nullable(),
    leaseUntil: isoDateTime.nullable(),
    createdAt: isoDateTime,
    startedAt: isoDateTime.nullable(),
    finishedAt: isoDateTime.nullable(),
    error: z.string().nullable(),
    targets: z
      .array(z.object({ sourceKey: z.string().min(1), itemId: z.string().min(1) }).strict())
      .optional(),
  })
  .strict()

// 调试接口与普通运行列表分开，只接收当前账号的一轮运行及少量最近结果。
export const automationDebugSchema = z
  .object({
    ownerId: identifierSchema,
    observedAt: isoDateTime,
    status: automationStatusSchema,
    releaseVersion: positiveIntegerSchema.nullable(),
    rules: z.array(
      z.object({
        id: identifierSchema,
        name: z.string(),
        enabled: z.boolean(),
        actions: z.array(
          z.enum([
            "attention",
            "ai_classify",
            "local_filter",
            "ai_transform",
            "ai_aggregate",
            "ai_dedupe",
            "group_entries",
            "presentation",
            "reading_decision",
            "display",
          ]),
        ),
      }),
    ),
    outcomes: z.object({
      total: revisionSchema,
      hidden: revisionSchema,
      tagged: revisionSchema,
      facts: revisionSchema,
      policyPending: revisionSchema,
    }),
    queue: z.object({ pending: revisionSchema, running: revisionSchema }),
    run: processingRunSchema.nullable(),
    report: z.unknown(),
    recent: z
      .array(
        z.object({
          inputSeq: positiveIntegerSchema,
          title: z.string(),
          status: z.enum(["keep", "hide", "needs_context"]),
          reason: z.string(),
          labels: z.array(z.string()),
          model: z.string(),
          reused: z.boolean(),
        }),
      )
      .max(3),
  })
  .strict()
export type AutomationDebug = z.infer<typeof automationDebugSchema>

const runsSchema = z
  .object({
    runs: z.array(processingRunSchema),
    reports: z.array(z.object({ triggerId: z.string().uuid(), report: z.unknown() }).strict()),
  })
  .strict()

export const processingInputWireSchema = z
  .object({
    seq: positiveIntegerSchema,
    sourceKey: z.string().min(1),
    itemId: z.string().min(1),
    contentVersion: z.string().min(1),
    receivedAt: isoDateTime,
    releaseVersion: positiveIntegerSchema.nullable(),
    generation: revisionSchema,
    // `skipped` 是「已读条目退出处理队列」引入的终态：已读条目不再消耗额度，
    // 状态机里必须有它，否则 /inputs 响应过不了这里的 .strict() 校验，
    // 详情面板会整体报「规则或服务响应无效」而拿不到任何输入。
    status: z.enum(["pending", "running", "succeeded", "failed", "skipped"]),
    current: z.boolean(),
  })
  .strict()

const processingInputSchema = processingInputWireSchema.transform(
  ({ seq, sourceKey, itemId, status }) => ({ seq, sourceKey, itemId, status }),
)
const inputsSchema = z
  .object({
    inputs: z.array(processingInputSchema),
  })
  .strict()
export type ProcessingEditor = z.infer<typeof processingEditorSchema>
export type ProcessingPreview = z.infer<typeof previewSchema>
export type ProcessingSchedule = z.infer<typeof scheduleSchema>
export type ProcessingScheduleConfig = z.infer<typeof scheduleConfigSchema>
// 列表只提交已加载元信息；正文由后台现有水合流程读取，避免另起一套模型执行器。
export type ProcessingListEntry = {
  id: string
  sourceKey: string
  title: string
  publishedAt: string
  url: string | null
  read: boolean | null
  description: string | null
}
export type ProcessingRun = z.infer<typeof processingRunSchema>
export type ProcessingRelease = z.infer<typeof releaseResultSchema>
export type ProcessingReleaseScope = z.infer<typeof releaseScopeSchema>
export type ProcessingReleaseImpact = z.infer<typeof processingReleaseImpactSchema>
export type ProcessingReleasePreview = z.infer<typeof processingReleasePreviewSchema>
export type ProcessingReleaseDetail = z.infer<typeof processingReleaseDetailSchema>
export type ProcessingInput = z.infer<typeof inputsSchema>["inputs"][number]
export class ProcessingRequestError extends Error {
  constructor(
    public readonly kind:
      "authorization" | "conflict" | "referenced" | "invalid" | "request" | "version",
    public readonly code?: "target_read" | "read_state_unknown",
  ) {
    super(kind)
  }
}

export function createProcessingClient(
  generate: (signal: AbortSignal) => Promise<string>,
  fetcher: (input: string, init: RequestInit) => Promise<Response> = fetch,
) {
  async function request<T>(
    path: string,
    method: "GET" | "PUT" | "POST" | "DELETE",
    schema: z.ZodType<T>,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<T> {
    signal.throwIfAborted()
    // 本机读取不生成官方凭据，写入继续走原有一次性授权。
    const localResponse = await tryLocalInformationRead(path, method, signal, body, fetcher).catch(
      (error: unknown) => {
        signal.throwIfAborted()
        throw new ProcessingRequestError(
          error instanceof LocalInformationReadError &&
            ["authorization", "account_mismatch"].includes(error.kind)
            ? "authorization"
            : error instanceof InformationReleaseMismatch
              ? "version"
              : "request",
        )
      },
    )
    const response =
      localResponse ??
      (await (async () => {
        // 每次请求交换主站新凭据，不缓存授权，也不复用官方 Actions 的写入接口。
        signal.throwIfAborted()
        const token = await generate(signal)
        signal.throwIfAborted()
        return fetcher(
          `/information/v1/${path}`,
          informationRequestInit({
            method,
            signal,
            credentials: "same-origin",
            cache: "no-store",
            headers: {
              "X-Folo-One-Time-Token": token,
              ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
      })())
    // 先检查发布号，再解释状态或解析配置，避免把旧页面误报为配置损坏。
    try {
      verifyInformationRelease(response)
    } catch (error) {
      if (error instanceof InformationReleaseMismatch) throw new ProcessingRequestError("version")
      throw error
    }
    if (!response.ok) {
      const detail = await response.json().catch(() => null)
      const referenced = z.object({ error: z.literal("tag_referenced") }).safeParse(detail).success
      // 只透传固定读态错误，试运行可以解释未读限制，不展示上游任意错误内容。
      const readError = z
        .object({ error: z.enum(["target_read", "read_state_unknown"]) })
        .safeParse(detail)
      throw new ProcessingRequestError(
        [401, 403].includes(response.status)
          ? "authorization"
          : referenced
            ? "referenced"
            : response.status === 409
              ? "conflict"
              : response.status === 400
                ? "invalid"
                : "request",
        readError.success ? readError.data.error : undefined,
      )
    }
    const parsed = schema.safeParse(await response.json())
    signal.throwIfAborted()
    if (!parsed.success) throw new ProcessingRequestError("invalid")
    return parsed.data
  }
  return {
    loadEditor: (signal: AbortSignal) =>
      request("automation/editor", "GET", automationEditorSchema, signal),
    loadAutomationStatus: (signal: AbortSignal) =>
      request("automation/status", "GET", automationStatusSchema, signal),
    loadAutomationDebug: (signal: AbortSignal) =>
      request("automation/debug", "GET", automationDebugSchema, signal),
    loadModelSettings: (signal: AbortSignal) =>
      request("processing/model-settings", "GET", processingModelSettingsSchema, signal),
    loadDecisionsSettings: (signal: AbortSignal) =>
      request("processing/decisions-settings", "GET", decisionsSettingsSchema, signal),
    saveDecisionsSettings: (
      settings: Omit<ProcessingDecisionsSettings, "hasApiKey" | "model" | "endpoint"> & {
        apiKey?: string
      },
      signal: AbortSignal,
    ) => request("processing/decisions-settings", "PUT", decisionsSettingsSchema, signal, settings),
    loadDecisionsAudit: (signal: AbortSignal) =>
      request("processing/decisions-audit", "GET", decisionsAuditSchema, signal),
    loadModelCatalog: (signal: AbortSignal) =>
      request("processing/model-catalog", "GET", processingModelCatalogSchema, signal),
    saveModelSettings: (
      settings: Omit<ProcessingModelSettings, "hasApiKey" | "openaiApiPreset" | "codexPreset"> & {
        apiKey?: string
      },
      signal: AbortSignal,
    ) =>
      request("processing/model-settings", "PUT", processingModelSettingsSchema, signal, settings),
    activateRules: (
      rules: AutomationRule[],
      expectedRevision: number,
      requestId: string,
      signal: AbortSignal,
    ) =>
      request("rules/activate-batch", "POST", ruleActivationSchema, signal, {
        rules: rules.map((rule) => ruleSchema.parse(rule)),
        expectedRevision,
        requestId,
      }),
    reorderRules: (
      ruleIds: string[],
      expectedRevision: number,
      requestId: string,
      signal: AbortSignal,
    ) =>
      request("rules/reorder-active", "POST", ruleActivationSchema, signal, {
        ruleIds,
        expectedRevision,
        requestId,
      }),
    previewUpgrade: (signal: AbortSignal) =>
      request("rules/upgrade-preview", "GET", ruleUpgradeSchema, signal),
    upgradeRules: (
      expectedRevision: number,
      expectedScheduleRevision: number,
      requestId: string,
      signal: AbortSignal,
    ) =>
      request("rules/upgrade", "POST", ruleActivationSchema, signal, {
        expectedRevision,
        expectedScheduleRevision,
        requestId,
      }),
    loadEffective: (signal: AbortSignal) =>
      request("configuration/effective", "GET", effectiveProcessingSchema, signal),
    activateRule: (
      rule: AutomationRule,
      expectedRevision: number,
      requestId: string,
      signal: AbortSignal,
    ) =>
      request(
        `rules/${encodeURIComponent(rule.id)}/activate`,
        "PUT",
        ruleActivationSchema,
        signal,
        {
          rule: ruleSchema.parse(rule),
          expectedRevision,
          requestId,
        },
      ),
    deleteRule: (id: string, expectedRevision: number, requestId: string, signal: AbortSignal) =>
      request(`rules/${encodeURIComponent(id)}/activate`, "DELETE", ruleActivationSchema, signal, {
        expectedRevision,
        requestId,
      }),
    activateGlobal: (
      markdown: string,
      expectedRevision: number,
      requestId: string,
      signal: AbortSignal,
      attention?: AttentionSettings,
    ) =>
      request("global-instructions/activate", "PUT", ruleActivationSchema, signal, {
        markdown,
        expectedRevision,
        requestId,
        // 旧调用省略关注配置，服务端保留原值而不会关闭已生效的关注清单。
        ...(attention === undefined ? {} : { attention }),
      }),
    createTag: (name: string, expectedRevision: number, signal: AbortSignal) =>
      request("subscription-tags", "POST", tagSnapshotSchema, signal, { name, expectedRevision }),
    renameTag: (id: string, name: string, expectedRevision: number, signal: AbortSignal) =>
      request(`subscription-tags/${encodeURIComponent(id)}`, "PUT", tagSnapshotSchema, signal, {
        name,
        expectedRevision,
      }),
    deleteTag: (id: string, expectedRevision: number, signal: AbortSignal) =>
      request(`subscription-tags/${encodeURIComponent(id)}`, "DELETE", tagSnapshotSchema, signal, {
        expectedRevision,
      }),
    bindTags: (
      sourceKeys: string[],
      tagIds: string[],
      operation: "add" | "remove",
      expectedRevision: number,
      signal: AbortSignal,
    ) =>
      request(
        "source-tags",
        "PUT",
        z
          .object({
            revision: revisionSchema,
            changedBindings: revisionSchema,
            sourceKeys: z.array(z.string().min(1)),
          })
          .strict(),
        signal,
        { sourceKeys, tagIds, operation, expectedRevision },
      ),
    load: (signal: AbortSignal) => request("configuration", "GET", processingEditorSchema, signal),
    save: (config: RuleSet, expectedRevision: number, signal: AbortSignal) =>
      request("configuration", "PUT", processingDraftSchema, signal, {
        config: ruleSetSchema.parse(config),
        expectedRevision,
      }),
    preview: (config: RuleSet, sourceKey: string, entryId: string, signal: AbortSignal) =>
      request("rules/preview", "POST", previewSchema, signal, {
        config: ruleSetSchema.parse(config),
        sourceKey,
        entryId,
      }),
    trial: (config: RuleSet, sourceKey: string, entryId: string, signal: AbortSignal) =>
      request("rules/trial", "POST", processingTrialSchema, signal, {
        config: ruleSetSchema.parse(config),
        sourceKey,
        entryId,
      }),
    loadSchedule: (signal: AbortSignal) => request("schedule", "GET", scheduleSchema, signal),
    saveSchedule: (
      config: ProcessingScheduleConfig,
      expectedRevision: number,
      signal: AbortSignal,
    ) => request("schedule", "PUT", scheduleSchema, signal, { expectedRevision, config }),
    startRun: (requestId: string, signal: AbortSignal) =>
      request("runs", "POST", processingRunSchema, signal, { requestId }),
    notifyListLoaded: (entries: ProcessingListEntry[], signal: AbortSignal) =>
      request(
        "processing/list-loaded",
        "POST",
        z
          .object({
            accepted: revisionSchema,
            trigger: processingRunSchema.nullable(),
          })
          .strict(),
        signal,
        { entries },
      ),
    loadRuns: (signal: AbortSignal) => request("runs", "GET", runsSchema, signal),
    releaseRuleSet: (
      expectedRevision: number,
      scope: ProcessingReleaseScope,
      requestId: string,
      signal: AbortSignal,
    ) =>
      request("rule-set-releases", "POST", releaseResultSchema, signal, {
        expectedRevision,
        scope,
        requestId,
      }),
    previewRelease: (scope: ProcessingReleaseScope, signal: AbortSignal) =>
      request("rule-set-releases/preview", "POST", processingReleasePreviewSchema, signal, {
        scope,
      }),
    loadRelease: (version: number, signal: AbortSignal) =>
      request(`rule-set-releases/${version}`, "GET", processingReleaseDetailSchema, signal),
    loadInputs: (signal: AbortSignal) => request("inputs", "GET", inputsSchema, signal),
  }
}

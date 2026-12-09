import { entryAttentionSchema, presentationPolicySchema } from "@follow/information-core"
import { z } from "zod"

import { oneTimeToken } from "~/lib/auth"

import { LocalInformationReadError, tryLocalInformationRead } from "./local-read-access"
import {
  InformationReleaseMismatch,
  informationRequestInit,
  verifyInformationRelease,
} from "./request-init"
import { getOneTimeToken, InformationLoadError } from "./session"

const isoDateTime = z.iso.datetime({ offset: true })
const auditSchema = z
  .object({
    cutoffAt: isoDateTime,
    maxSeq: z.number().int().nonnegative(),
    appliedRelease: z.number().int().nonnegative().nullable(),
    currentDecisionId: z.string().nullable(),
    storyRevision: z.number().int().positive().nullable(),
  })
  .strict()
const storySchema = z
  .object({
    id: z.string(),
    aggregationRuleId: z.string(),
    aggregationScopeVersion: z.string(),
    status: z.enum(["active", "merged", "split", "repairing"]),
    currentRevision: z.number().int().positive(),
    currentSubstantiveRevision: z.number().int().nonnegative(),
    mergedInto: z.string().nullable(),
    splitInto: z.array(z.string()),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict()
const decisionSchema = z
  .object({
    id: z.string(),
    status: z.enum(["keep", "hide", "needs_context"]),
    title: z.string(),
    summary: z.string(),
    reason: z.string(),
    labels: z.array(z.string()),
    policy: presentationPolicySchema,
  })
  .strict()
const readyEntrySchema = z
  .object({
    kind: z.literal("entry"),
    state: z.literal("ready"),
    ordinal: z.number().int().nonnegative(),
    inputSeq: z.number().int().positive(),
    sourceKey: z.string(),
    itemId: z.string(),
    title: z.string(),
    url: z.string().nullable(),
    read: z.boolean().nullable(),
    receivedAt: isoDateTime,
    decision: decisionSchema,
    audit: auditSchema,
  })
  .strict()
const pendingEntrySchema = z
  .object({
    kind: z.literal("entry"),
    state: z.literal("pending"),
    ordinal: z.number().int().nonnegative(),
    inputSeq: z.number().int().positive(),
    sourceKey: z.string(),
    itemId: z.string(),
    title: z.string(),
    url: z.string().nullable(),
    read: z.boolean().nullable(),
    receivedAt: isoDateTime,
    status: z.string(),
    decision: z.null(),
    audit: auditSchema,
  })
  .strict()
const readyStorySchema = z
  .object({
    kind: z.literal("story"),
    state: z.literal("ready"),
    ordinal: z.number().int().nonnegative(),
    story: storySchema,
    revision: z.number().int().positive(),
    title: z.string(),
    body: z.string(),
    audit: auditSchema,
  })
  .strict()
const repairingSchema = z
  .object({
    kind: z.enum(["entry", "story"]),
    state: z.literal("repairing"),
    ordinal: z.number().int().nonnegative(),
    inputSeq: z.number().int().positive().nullable(),
    storyId: z.string().nullable(),
    audit: auditSchema,
  })
  .strict()
export const readingSnapshotItemSchema = z.union([
  readyEntrySchema,
  pendingEntrySchema,
  readyStorySchema,
  repairingSchema,
])
export const readingSnapshotSchema = z
  .object({
    id: z.uuid(),
    cutoffAt: isoDateTime,
    maxSeq: z.number().int().nonnegative(),
    createdAt: isoDateTime,
    latestAvailable: z.boolean(),
  })
  .strict()
const readingSnapshotCountsSchema = z
  .object({
    standalone: z.number().int().nonnegative(),
    stories: z.number().int().nonnegative(),
    hidden: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    // 已读跳过是后加的桶；旧版本服务不会返回它，缺省时按 0 处理。
    skipped: z.number().int().nonnegative().optional(),
    failed: z.number().int().nonnegative(),
  })
  .strict()
const readingProcessingStatusSchema = z
  .object({
    runStatus: z
      .enum([
        "pending",
        "running",
        "succeeded",
        "retry_wait",
        "needs_context",
        "deferred_budget",
        "failed",
        "cancelled",
      ])
      .nullable(),
    sourceTotal: z.number().int().nonnegative(),
    incompleteSources: z.number().int().nonnegative().nullable(),
    sourceStatusAt: isoDateTime.nullable(),
  })
  .strict()
const readingScheduleStatusSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    timeZone: z.string().min(1).nullable(),
    nextScheduledStartLocal: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u)
      .nullable(),
    nextScheduledReadyLocal: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u)
      .nullable(),
    readyByLeadMinutes: z.number().int().positive().nullable(),
    pollIntervalMinutes: z.number().int().positive().nullable(),
    nextPollAt: isoDateTime.nullable(),
  })
  .strict()
export const readingSnapshotResponseSchema = z
  .object({
    snapshot: readingSnapshotSchema,
    // 兼容升级期间的旧服务和测试 fixture；新服务会完整返回三组状态。
    counts: readingSnapshotCountsSchema.optional(),
    processing: readingProcessingStatusSchema.optional(),
    schedule: readingScheduleStatusSchema.optional(),
  })
  .strict()
export const readingSnapshotPageSchema = z
  .object({
    snapshot: readingSnapshotSchema,
    view: z.enum([
      "smart",
      "standalone",
      "all",
      "hidden",
      "pending",
      "skipped",
      "failed",
      "stories",
    ]),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(50),
    total: z.number().int().nonnegative(),
    items: z.array(readingSnapshotItemSchema),
  })
  .strict()
const entryMetadataSchema = z
  .object({ sourceSyncedAt: isoDateTime.nullable(), listMembershipVersion: z.number().int() })
  .strict()
export const readingEntriesSchema = z
  .object({
    entries: z.array(
      z
        .object({
          seq: z.number().int().positive(),
          sourceKey: z.string().min(1),
          itemId: z.string().min(1),
          title: z.string(),
          url: z.string().nullable(),
          read: z.boolean().nullable(),
          receivedAt: isoDateTime,
          status: z.string().min(1),
          decision: decisionSchema.nullable(),
          reviewNeeded: z.boolean(),
          issueCount: z.number().int().nonnegative(),
          override: z
            .object({
              inputSeq: z.number().int().positive(),
              mode: z.enum(["automatic", "restore", "hide"]),
              revision: z.number().int().nonnegative(),
            })
            .strict(),
          metadata: entryMetadataSchema,
        })
        // 这里对应 ProcessingEntryListItem；显式保留正式字段，同时拒绝正文等未授权扩展。
        .strict(),
    ),
  })
  .strict()
const revisionSchema = z
  .object({
    storyId: z.string(),
    revision: z.number().int().positive(),
    title: z.string(),
    body: z.string(),
    aggregationRuleId: z.string(),
    aggregationScopeVersion: z.string(),
    appliedRuleSetVersion: z.number().int().positive(),
    instructionFingerprint: z.string(),
    substantiveRevision: z.number().int().nonnegative(),
    substantiveContentFingerprint: z.string(),
    displayFingerprint: z.string(),
    createdAt: isoDateTime,
    members: z.array(
      z.object({ inputSeq: z.number().int().positive(), decisionId: z.string() }).strict(),
    ),
    sourceSpans: z.array(
      z
        .object({
          id: z.string(),
          inputSeq: z.number().int().positive(),
          sourceItemId: z.string(),
          contentVersion: z.string(),
          fragmentId: z.string(),
          quote: z.string(),
          sourceRole: z.string(),
        })
        .strict(),
    ),
    citations: z.array(
      z.object({ id: z.string(), sourceSpanId: z.string(), sentenceId: z.string() }).strict(),
    ),
    sentences: z.array(
      z.object({ id: z.string(), text: z.string(), citationIds: z.array(z.string()) }).strict(),
    ),
    facts: z.array(
      z
        .object({
          id: z.string(),
          kind: z.enum(["fact", "source_claim", "inference"]),
          text: z.string(),
          citationIds: z.array(z.string()),
          dependsOnFactIds: z.array(z.string()),
        })
        .strict(),
    ),
  })
  .strict()
const storyLinkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("current"), story: storySchema, revision: revisionSchema }),
  z.object({ kind: z.literal("merged"), story: storySchema, mergedInto: z.string() }),
  z.object({
    kind: z.literal("split"),
    story: storySchema,
    splitInto: z.array(z.string()),
    independentInputSeqs: z.array(z.number().int().positive()),
  }),
  z.object({ kind: z.literal("repairing"), story: storySchema }),
  z.object({ kind: z.literal("independent"), story: storySchema, reason: z.string() }),
  z.object({ kind: z.literal("missing") }),
])
export const readingStorySchema = storyLinkSchema
const researchPackReferenceSchema = z
  .object({
    inputSeq: z.number().int().positive(),
    sourceKey: z.string(),
    itemId: z.string(),
    title: z.string(),
    url: z.string().nullable(),
    quote: z.string(),
  })
  .strict()
export const researchPackSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    storyId: z.string(),
    revision: z.number().int().positive(),
    title: z.string(),
    markdown: z.string(),
    references: z.array(researchPackReferenceSchema),
  }),
  z.object({
    status: z.enum(["repairing", "missing"]),
    storyId: z.string(),
    revision: z.null(),
    title: z.null(),
    markdown: z.null(),
    references: z.array(researchPackReferenceSchema).length(0),
  }),
])
/**
 * 时间线内联综述摘要（§6 场景二）。来源数、更新时间、按句分组的引用都由服务端给出，
 * 渲染层不再自己数一遍引用，避免两套口径。
 */
const storyDigestCitationSchema = z
  .object({
    id: z.string(),
    quote: z.string(),
    sourceKey: z.string(),
    sourceTitle: z.string(),
    sourceUrl: z.string().nullable(),
  })
  .strict()
const storyDigestSourceSchema = z
  .object({
    inputSeq: z.number().int().positive(),
    sourceKey: z.string(),
    itemId: z.string(),
    title: z.string(),
    url: z.string().nullable(),
  })
  .strict()
const storyDigestSentenceSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    citations: z.array(storyDigestCitationSchema),
  })
  .strict()
const storyDigestDeltaFactSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["fact", "source_claim", "inference"]),
    text: z.string(),
    dependencies: z.array(z.string()),
    citations: z.array(storyDigestCitationSchema),
  })
  .strict()
const storyReadDeltaSchema = z
  .object({
    scope: z.enum([
      "first_read",
      "since_read",
      "up_to_date",
      "older_version",
      "baseline_unavailable",
    ]),
    fromRevision: z.number().int().positive().nullable(),
    toRevision: z.number().int().positive(),
    currentRevision: z.number().int().positive(),
    fromSubstantiveRevision: z.number().int().nonnegative(),
    toSubstantiveRevision: z.number().int().nonnegative(),
    substantiveUpdateCount: z.number().int().nonnegative(),
    added: z.array(storyDigestDeltaFactSchema),
    removed: z.array(storyDigestDeltaFactSchema),
    revised: z.array(
      z.object({ before: storyDigestDeltaFactSchema, after: storyDigestDeltaFactSchema }).strict(),
    ),
  })
  .strict()
export const storyDigestSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      storyId: z.string(),
      revision: z.number().int().positive(),
      title: z.string(),
      body: z.string(),
      updatedAt: isoDateTime,
      sourceCount: z.number().int().nonnegative(),
      sources: z.array(storyDigestSourceSchema),
      sentences: z.array(storyDigestSentenceSchema),
      uncitedSentenceCount: z.number().int().nonnegative(),
      // 旧服务仍能读取正文；没有差异投影时不伪造“无更新”的结论。
      readDelta: storyReadDeltaSchema.optional(),
      attention: entryAttentionSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.enum(["repairing", "missing"]),
      storyId: z.string(),
      revision: z.null(),
      title: z.null(),
      body: z.null(),
      updatedAt: z.null(),
      sourceCount: z.literal(0),
      sources: z.array(storyDigestSourceSchema).length(0),
      sentences: z.array(storyDigestSentenceSchema).length(0),
      uncitedSentenceCount: z.literal(0),
    })
    .strict(),
])
const mutationResultSchema = z
  .object({
    inputSeq: z.number().int().positive(),
    mode: z.enum(["automatic", "restore", "hide"]),
    revision: z.number().int().positive(),
  })
  .strict()
const retryResultSchema = z
  .object({ inputSeq: z.number().int().positive(), status: z.string().min(1) })
  .strict()
const readResultSchema = z
  .object({
    storyId: z.string(),
    readStatus: z
      .object({
        readSubstantiveRevision: z.number().int().nonnegative(),
        unread: z.boolean(),
      })
      .strict(),
  })
  .strict()
const correctionSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["member_removed", "material_withdrawn", "merged", "split", "undo"]),
    storyIds: z.array(z.string()),
    baseRevisions: z.record(z.string(), z.number().int().positive()),
    payload: z.record(z.string(), z.unknown()),
    undoOf: z.string().nullable(),
    undoneBy: z.string().nullable(),
    createdAt: isoDateTime,
  })
  .strict()
const mergeResultSchema = z
  .object({ correction: correctionSchema, revision: revisionSchema })
  .strict()
const splitResultSchema = z.union([
  z
    .object({
      correction: correctionSchema,
      childIds: z.array(z.uuid()),
      independentInputSeqs: z.array(z.number().int().positive()),
    })
    .strict(),
  z.object({ correction: correctionSchema, revisions: z.array(revisionSchema) }).strict(),
])
const withdrawalResultSchema = correctionSchema

export type ReadingSnapshot = z.infer<typeof readingSnapshotSchema>
export type ReadingSnapshotItem = z.infer<typeof readingSnapshotItemSchema>

export function readingEntryPresentation(
  item: { title: string; decision: { id: string; title: string; summary: string } },
  review: {
    decision: { id: string } | null
    reviewNeeded: boolean
    issueCount: number
  } | null,
) {
  // 反馈必须命中快照展示的同一 decision；旧决定反馈不能覆盖新摘要。
  const reviewNeeded = Boolean(
    review?.reviewNeeded && review.decision?.id === item.decision.id && review.issueCount > 0,
  )
  return reviewNeeded
    ? {
        title: item.title,
        summary: null,
        summaryKey: "processing.reader.review_needed" as const,
        aiSummary: item.decision.summary,
        issueCount: review!.issueCount,
      }
    : {
        title: item.decision.title,
        summary: item.decision.summary,
        summaryKey: null,
        aiSummary: null,
        issueCount: 0,
      }
}

export function readingPendingMessageKey(status: string) {
  // 主列表直接区分处理状态，避免失败条目继续显示为排队中。
  if (status === "failed") return "processing.reader.pending_failed" as const
  if (status === "running") return "processing.reader.pending_running" as const
  return "processing.reader.pending" as const
}
export type ReadingSnapshotPage = z.infer<typeof readingSnapshotPageSchema>
export type ReadingEntry = Extract<ReadingSnapshotItem, { kind: "entry" }>
export type ReadingStory = z.infer<typeof storyLinkSchema>
export type ReadingStories = ReadingStory[]
export type ReadingView = ReadingSnapshotPage["view"]
export type ReadingEntryOverride = z.infer<typeof readingEntriesSchema>["entries"][number]
export type ResearchPack = z.infer<typeof researchPackSchema>
export type StoryDigest = z.infer<typeof storyDigestSchema>
export type ReadingMutation =
  | z.infer<typeof mutationResultSchema>
  | z.infer<typeof retryResultSchema>
  | z.infer<typeof readResultSchema>
  | z.infer<typeof correctionSchema>

export class ReadingRequestError extends Error {
  constructor(readonly kind: "authorization" | "conflict" | "request" | "version") {
    super(kind)
    this.name = "ReadingRequestError"
  }
}

export async function readingRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  body?: object | (() => object),
): Promise<T> {
  signal.throwIfAborted()
  // 本机只读先使用短时本地会话；返回 null 才继续原有官方授权流程。
  // A deferred write body is collected after authentication; it always uses an official credential.
  const localResponse =
    typeof body === "function"
      ? null
      : await tryLocalInformationRead(
          `/information/v1/${path}`,
          body === undefined ? "GET" : "POST",
          signal,
          body,
        ).catch((error: unknown) => {
          signal.throwIfAborted()
          throw new ReadingRequestError(
            error instanceof InformationReleaseMismatch
              ? "version"
              : error instanceof LocalInformationReadError &&
                  ["authorization", "account_mismatch"].includes(error.kind)
                ? "authorization"
                : "request",
          )
        })
  const response =
    localResponse ??
    (await (async () => {
      signal.throwIfAborted()
      const token = await oneTimeToken
        .generate({ fetchOptions: { signal } })
        .then(getOneTimeToken)
        .catch((error: unknown) => {
          signal.throwIfAborted()
          throw new ReadingRequestError(
            error instanceof InformationLoadError &&
              ["authorization", "account_mismatch"].includes(error.kind)
              ? "authorization"
              : "request",
          )
        })
      signal.throwIfAborted()
      return fetch(
        `/information/v1/${path}`,
        informationRequestInit({
          method: body === undefined ? "GET" : "POST",
          credentials: "same-origin",
          cache: "no-store",
          signal,
          headers: {
            "X-Folo-One-Time-Token": token,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined
            ? {}
            : { body: JSON.stringify(typeof body === "function" ? body() : body) }),
        }),
      )
    })())
  // 正常凭据提交也核对发布号，不能把旧页面的409当作生成失败或普通数据冲突。
  try {
    verifyInformationRelease(response)
  } catch (error) {
    if (error instanceof InformationReleaseMismatch) throw new ReadingRequestError("version")
    throw error
  }
  if (!response.ok)
    throw new ReadingRequestError(
      [401, 403].includes(response.status)
        ? "authorization"
        : response.status === 409
          ? "conflict"
          : "request",
    )
  const parsed = schema.safeParse(await response.json())
  if (!parsed.success) throw new ReadingRequestError("request")
  signal.throwIfAborted()
  // 人工纠错立即失效当前阅读投影；查询分页和后台新结果不触发列表换位。
  if (
    body !== undefined &&
    /(?:\/override|\/semantic-overrides|\/corrections|\/undo|\/withdraw|\/remove-member|\/split|^stories\/merge)$/.test(
      path,
    )
  )
    window.dispatchEvent(new Event("processing-reading-invalidated"))
  return parsed.data
}

export const loadReadingSnapshot = (signal: AbortSignal) =>
  readingRequest("reading-snapshot", readingSnapshotResponseSchema, signal)
export const refreshReadingSnapshot = (signal: AbortSignal) =>
  readingRequest("reading-snapshot/refresh", readingSnapshotResponseSchema, signal, {})
export const loadReadingSnapshotPage = (
  snapshotId: string,
  view: ReadingView,
  offset: number,
  signal: AbortSignal,
) =>
  readingRequest("reading-snapshot", readingSnapshotPageSchema, signal, {
    snapshotId,
    view,
    offset,
    limit: 50,
  })
export const loadEntryOverrides = async (signal: AbortSignal) => {
  const response = await readingRequest("processing/entries", readingEntriesSchema, signal)
  return new Map(response.entries.map((entry) => [entry.seq, entry]))
}
export const loadResearchPack = (storyId: string, signal: AbortSignal) =>
  readingRequest(`research-pack/${encodeURIComponent(storyId)}`, researchPackSchema, signal)

// 指定修订时读取快照正文，后台新版本不能静默替换正在阅读的文章。
export const loadStoryDigest = (storyId: string, signal: AbortSignal, revision?: number) =>
  readingRequest(
    `processing/stories/${encodeURIComponent(storyId)}/digest`,
    storyDigestSchema,
    signal,
    revision ? { revision } : undefined,
  )

export const mutationSchemas = {
  override: mutationResultSchema,
  retry: retryResultSchema,
  read: readResultSchema,
  correction: correctionSchema,
  merge: mergeResultSchema,
  split: splitResultSchema,
  withdraw: withdrawalResultSchema,
} as const

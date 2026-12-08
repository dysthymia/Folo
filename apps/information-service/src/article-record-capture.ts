import type { DatabaseSync } from "node:sqlite"

import type { ArticleRecordRef, ArticleRecordWrite } from "./article-records-journal"
import type { ProcessingInput } from "./automation-store"
import type { CodexJsonOptions } from "./codex"
import { CodexRunError, runCodexJson } from "./codex"
import { ContentModelDeferred } from "./content-model-backoff"
import { DECISIONS_CANONICAL_MODEL } from "./decisions-config"
import { DecisionsError, requestDecisions } from "./openrouter-decisions"
import { ENTRY_PROMPT_VERSION } from "./processing-prompt"
import { afterSqliteCommit } from "./sqlite-write"
import type { Store } from "./store"

export type ArticleRecordSink = (owner: string, record: ArticleRecordWrite) => void
type Context = Pick<
  ArticleRecordWrite,
  "stage" | "refs" | "batchId" | "rule" | "version" | "inputSummary"
>

// 只选择用于定位原文的显示字段。上下文、附件、账户信息及提示词均不复制到日志。
export function articleRef(
  entry: {
    id: string
    sourceKey: string
    url?: string | null
    title?: string | null
    description?: string | null
  },
  materialFingerprint?: string,
): ArticleRecordRef {
  return {
    id: entry.id,
    sourceKey: entry.sourceKey,
    url: entry.url ?? undefined,
    title: entry.title?.slice(0, 300),
    inputSummary: (entry.description || entry.title)?.slice(0, 300),
    materialFingerprint,
  }
}

// 日志旁路失败不能改变处理或重试结果，也不把含模型内容的异常送入普通日志。
export function recordArticle(
  sink: ArticleRecordSink | undefined,
  owner: string,
  make: () => ArticleRecordWrite,
) {
  if (!sink) return
  try {
    sink(owner, make())
  } catch {
    /* 封存不可用时保留业务结论。 */
  }
}

// 写锁重试或保存点回滚时不产生“已应用”记录，组装日志也移出主库的写事务。
export function recordCommittedArticle(
  db: DatabaseSync,
  sink: ArticleRecordSink | undefined,
  owner: string,
  make: () => ArticleRecordWrite,
) {
  if (sink) afterSqliteCommit(db, () => recordArticle(sink, owner, make))
}

// 每次真实执行只关联一次批回执；业务应用动作在版本和事务守卫通过之后单独登记。
export function articleModel(
  sink: ArticleRecordSink | undefined,
  owner: string,
  context: () => Context,
  execute = runCodexJson,
): typeof runCodexJson {
  if (!sink) return execute
  return async <T>(options: CodexJsonOptions<T>) => {
    let receipt: Parameters<NonNullable<CodexJsonOptions<T>["surfaceReceipt"]>>[0] | undefined
    const start = Date.now()
    const write = (
      status: ArticleRecordWrite["status"],
      action: string,
      parsed?: unknown,
      reason?: string,
      usage?: unknown,
    ) =>
      recordArticle(sink, owner, () => ({
        ...context(),
        status,
        action,
        parsed,
        reason,
        model: options.model,
        startedAt: receipt?.startedAt ?? start,
        durationMs: receipt?.durationMs ?? Date.now() - start,
        callId: receipt?.requestId,
        rawResponse: receipt?.rawResponse,
        usage: receipt?.usage ?? usage,
      }))
    try {
      const result = await execute({
        ...options,
        surfaceReceipt: (value) => {
          receipt = value
        },
      })
      write("completed", "模型响应已通过结构校验", result.result, undefined, result.usage)
      return result
    } catch (error) {
      const deferred = error instanceof ContentModelDeferred
      write(
        deferred ? "pending" : "failed",
        deferred ? "暂缓模型提交" : "未取得有效模型结果",
        undefined,
        deferred
          ? "共享模型退避中"
          : error instanceof CodexRunError
            ? error.code
            : "execution_failed",
        error instanceof CodexRunError ? error.usage : undefined,
      )
      throw error
    }
  }
}

// 旧单篇通道既有独立运行也有共享请求；在实际选择执行方式之后绑定输入，缓存命中不伪造调用。
export function processingArticleModel(
  store: Store,
  inputs: () => ProcessingInput[],
  rule: string,
  execute = runCodexJson,
  triggerId?: string,
) {
  const sink = store.contentTags?.articleRecord
  const owner = sink && store.ownerId
  if (!owner) return execute
  return articleModel(
    sink,
    owner,
    () => {
      const rows = inputs()
      return {
        stage: "filter",
        rule,
        version: String(ENTRY_PROMPT_VERSION),
        batchId: triggerId ?? String(rows[0]?.seq),
        inputSummary: rule,
        refs: rows.map((row) => ({
          ...articleRef(row.body, row.contentVersion),
          parsed: {
            inputSeq: row.seq,
            generation: row.generation,
            releaseVersion: row.releaseVersion,
          },
        })),
      }
    },
    execute,
  )
}

// Decisions 返回公开的分类字段，实际收到的 answers 文本和结构化结果分开记录。
export function articleDecisions(
  sink: ArticleRecordSink | undefined,
  owner: string | null | undefined,
  context: () => Context,
  execute = requestDecisions,
): typeof requestDecisions {
  if (!sink || !owner) return execute
  return async (request) => {
    let rawResponse: string | undefined
    const startedAt = Date.now()
    try {
      const value = await execute({
        ...request,
        publicAnswer: (text) => {
          rawResponse = text
        },
      })
      recordArticle(sink, owner, () => ({
        ...context(),
        startedAt,
        durationMs: Date.now() - startedAt,
        status: "completed",
        model: value.model,
        callId: value.id,
        usage: value.usage,
        rawResponse,
        parsed: value.answers,
        action: "公开决策答案已通过协议校验",
        reason: rawResponse ? undefined : "供应商回答缺少可安全逐字保存的公开文本",
      }))
      return value
    } catch (error) {
      recordArticle(sink, owner, () => ({
        ...context(),
        startedAt,
        durationMs: Date.now() - startedAt,
        status: "failed",
        model: DECISIONS_CANONICAL_MODEL,
        usage: error instanceof DecisionsError ? error.usage : undefined,
        parsed:
          error instanceof DecisionsError && error.status
            ? { httpStatus: error.status }
            : undefined,
        action: "未取得可验证的公开决策回答",
        reason: error instanceof DecisionsError ? error.code : "execution_failed",
      }))
      throw error
    }
  }
}

import { z } from "zod"

import { readingRequest } from "./processing-reader-client"

const articleRecordEntrySchema = z.object({
  id: z.string(),
  sourceKey: z.string(),
  sourceTitle: z.string().optional(),
  title: z.string().nullable(),
  url: z.string().nullable(),
})

const articleRecordSchema = z.object({
  recordId: z.string(),
  origin: z.enum(["recorded", "historical"]),
  stage: z.enum([
    "tags",
    "calibration",
    "dedupe",
    "exact_dedupe",
    "semantic_dedupe",
    "event",
    "roundup",
    "filter",
    "story",
  ]),
  status: z.enum(["pending", "completed", "failed", "skipped"]),
  timestamp: z.number().int().nonnegative().max(8_640_000_000_000_000).nullable(),
  rule: z.string().optional(),
  version: z.string().optional(),
  model: z.string().optional(),
  execution: z.literal("local").optional(),
  batchId: z.string().optional(),
  callId: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  inputSummary: z.string().optional(),
  materialFingerprint: z.string().optional(),
  rawResponse: z.string().optional(),
  rawResponseState: z.enum(["missing", "stored", "redacted", "truncated", "withheld"]),
  parsed: z.unknown().optional(),
  action: z.string().optional(),
  reason: z.string().optional(),
  usage: z.unknown().optional(),
})

const articleRecordsSchema = z.object({
  entries: z.array(articleRecordEntrySchema),
  selected: articleRecordEntrySchema.nullable(),
  records: z.array(articleRecordSchema),
  journalUnavailable: z.boolean(),
})

export type ArticleRecord = z.infer<typeof articleRecordSchema>
export type ArticleRecordEntry = z.infer<typeof articleRecordEntrySchema>
export type ArticleRecordsResult = z.infer<typeof articleRecordsSchema>

export type ArticleRecordQuery = { id: string; sourceKey?: string } | { url: string }

export async function loadArticleRecords(query: ArticleRecordQuery, signal: AbortSignal) {
  const params = new URLSearchParams()
  if ("url" in query) {
    params.set("url", query.url)
  } else {
    params.set("id", query.id)
    if (query.sourceKey) params.set("sourceKey", query.sourceKey)
  }
  const result = await readingRequest(
    `processing/article-records?${params}`,
    articleRecordsSchema,
    signal,
  )
  const { selected, entries, records } = result
  // 即使接口返回了详情，也只在条目和来源都与本次查询相符时展示。
  if (
    (!selected && records.length > 0) ||
    (selected &&
      (entries.length !== 1 ||
        !entries.some(
          ({ id, sourceKey }) => id === selected.id && sourceKey === selected.sourceKey,
        ) ||
        ("id" in query &&
          (selected.id !== query.id ||
            (query.sourceKey && selected.sourceKey !== query.sourceKey)))))
  ) {
    throw new Error("article_record_identity_mismatch")
  }
  return result
}

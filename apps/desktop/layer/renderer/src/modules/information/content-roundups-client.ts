import { z } from "zod"

import { contentTagLabelsSchema } from "./content-tag-schema"
import { readingRequest } from "./processing-reader-client"

const contentRoundupSchema = z.object({
  id: z.string().startsWith("ctr_"),
  revision: z.number().int().positive(),
  title: z.string(),
  updatedAt: z.string(),
  sources: z.array(
    z.object({
      id: z.string(),
      sourceKey: z.string(),
      title: z.string(),
      description: z.string(),
      sourceTitle: z.string(),
      // 兼容尚未返回成员标签的旧版详情。
      labels: contentTagLabelsSchema.default([]),
      // 旧汇总未分组，新汇总的个别资料也可能没有小标题。
      section: z.string().nullish(),
      url: z.string().nullable(),
      publishedAt: z.string(),
    }),
  ),
})
export type ContentRoundup = z.infer<typeof contentRoundupSchema>

// 列表快照可能略旧；汇总正文始终按稳定身份读取最新成员。
export const loadContentRoundup = (id: string, signal: AbortSignal) =>
  readingRequest(
    `processing/content-roundups/${encodeURIComponent(id)}`,
    contentRoundupSchema,
    signal,
  )

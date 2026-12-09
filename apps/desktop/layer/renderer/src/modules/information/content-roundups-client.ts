import { z } from "zod"

import { contentTagLabelsSchema } from "./content-tag-schema"
import { readingRequest } from "./processing-reader-client"

const contentRoundupSchema = z.object({
  id: z.string().startsWith("ctr_"),
  revision: z.number().int().positive(),
  readerState: z
    .object({ read: z.boolean(), collected: z.boolean(), hasImportantUpdate: z.boolean() })
    .optional(),
  title: z.string(),
  updatedAt: z.string(),
  sources: z.array(
    z.object({
      id: z.string(),
      sourceKey: z.string(),
      title: z.string(),
      description: z.string(),
      sourceTitle: z.string(),
      // 旧详情无标记时同样逐篇展示；新服务只标出同卡已有代表的确证重复。
      duplicateOf: z.string().optional(),
      readingKind: z
        .enum(["report", "development", "correction", "analysis", "reaction", "context"])
        .optional(),
      importantUpdate: z.boolean().optional(),
      related: z.boolean().optional(),
      highlight: z.string().optional(),
      read: z.boolean().nullish(),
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
const requestRoundup = (id: string, signal: AbortSignal) =>
  readingRequest(
    `processing/content-roundups/${encodeURIComponent(id)}`,
    contentRoundupSchema,
    signal,
  )

type PendingRoundup = {
  controller: AbortController
  promise: Promise<ContentRoundup>
  subscribers: number
}
const pending = new Map<string, PendingRoundup>()

// The detail view and the reader toolbar open together. Share only an in-flight
// request for the same owner and story; private read state never has a time-based cache.
export async function loadContentRoundup(id: string, signal: AbortSignal, owner: string) {
  signal.throwIfAborted()
  const key = JSON.stringify([owner, id])
  let entry = pending.get(key)
  if (!entry) {
    const controller = new AbortController()
    const promise = requestRoundup(id, controller.signal)
      .then((detail) => {
        if (detail.id !== id) throw new Error("mismatched_roundup")
        return detail
      })
      .finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key)
      })
    entry = { controller, promise, subscribers: 0 }
    pending.set(key, entry)
  }
  entry.subscribers++
  const release = () => {
    if (--entry.subscribers === 0 && pending.get(key) === entry) {
      pending.delete(key)
      entry.controller.abort()
    }
  }
  signal.addEventListener("abort", release, { once: true })
  try {
    const detail = await entry.promise
    signal.throwIfAborted()
    return detail
  } finally {
    if (!signal.aborted) release()
    signal.removeEventListener("abort", release)
  }
}

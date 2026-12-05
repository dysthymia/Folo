import { useEntryStore } from "@follow/store/entry/store"
import type { EntryModel } from "@follow/store/entry/types"
import { useWhoami } from "@follow/store/user/hooks"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import { z } from "zod"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"

import { contentTagLabelsSchema } from "./content-tag-schema"
import type { ContentTagInput } from "./content-tags-cache"
import { ContentTagsCache, ContentTagsRequestError } from "./content-tags-cache"
import { readingRequest, ReadingRequestError } from "./processing-reader-client"

export const contentTagsResponseSchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      sourceKey: z.string(),
      status: z.enum(["pending", "running", "ready", "failed", "missing", "excluded"]),
      labels: contentTagLabelsSchema,
    }),
  ),
})
const clients = new Map<string, ContentTagsCache>()
const noSubscribe = () => () => {}
const emptySnapshot = () => null

// 只传完整材料的双32位变更签名，避免为去重把全文和附件重复上传；标签仍使用原片段。
const materialVersions = new WeakMap<EntryModel, string>()
function materialVersion(entry: EntryModel) {
  if (!entry.content) return null
  const cached = materialVersions.get(entry)
  if (cached) return cached
  const value = JSON.stringify([entry.content, entry.media, entry.attachments, entry.extra])
  let first = 2166136261,
    second = 5381
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 16777619)
    second = Math.imul(second, 33) ^ code
  }
  const version = `${value.length}:${(first >>> 0).toString(16)}:${(second >>> 0).toString(16)}`
  materialVersions.set(entry, version)
  return version
}

// 官方 store 的空读态保留为 unknown；inbox 使用真实 handle，不能拼成 feed 来源。
export function contentTagInput(entry: EntryModel | undefined): ContentTagInput | null {
  if (!entry || !Number.isFinite(entry.publishedAt?.getTime())) return null
  const sourceKey = entry.inboxHandle
    ? `inbox/${entry.inboxHandle}`
    : entry.feedId
      ? `feed/${entry.feedId}`
      : null
  if (!sourceKey) return null
  return {
    id: entry.id,
    sourceKey,
    // 标签只发送轻量材料，比较缓存时也使用同一截取范围，忽略正文末尾的无关变化。
    title: (entry.title ?? "").slice(0, 500),
    url: entry.url ?? null,
    publishedAt: entry.publishedAt.toISOString(),
    read: typeof entry.read === "boolean" ? entry.read : null,
    description: entry.description?.slice(0, 1000) ?? null,
    content: entry.content?.slice(0, 5000) ?? null,
    materialVersion: materialVersion(entry),
  }
}

function clientFor(owner: string) {
  let client = clients.get(owner)
  if (!client) {
    client = new ContentTagsCache(async (entries, signal, readOnly) => {
      const path = readOnly
        ? `processing/content-tags?entries=${encodeURIComponent(JSON.stringify(entries.map(({ id, sourceKey }) => ({ id, sourceKey }))))}`
        : "processing/content-tags/query"
      try {
        const response = await readingRequest(
          path,
          contentTagsResponseSchema,
          signal,
          readOnly ? undefined : { entries },
        )
        return response.entries
      } catch (error) {
        throw new ContentTagsRequestError(
          error instanceof ReadingRequestError &&
            (error.kind === "version" || error.kind === "authorization")
            ? error.kind
            : "request",
        )
      }
    })
    clients.set(owner, client)
    // 账号隔离同时限制长期驻留；在途实例只由自己的订阅继续持有。
    if (clients.size > 2) clients.delete(clients.keys().next().value!)
  }
  return client
}

export function useContentTags(entryId: string, visible = true) {
  const owner = useWhoami()?.id
  const entry = useEntryStore((state) => state.data[entryId])
  const input = useMemo(() => contentTagInput(entry), [entry])
  const client = useMemo(() => (owner && isLocalFoloHost() ? clientFor(owner) : null), [owner])
  const subscribe = useCallback(
    (listener: () => void) =>
      client && input && visible ? client.subscribe(input, listener) : noSubscribe(),
    [client, input, visible],
  )
  const snapshot = useCallback(() => (client && input ? client.get(input) : null), [client, input])
  return useSyncExternalStore(subscribe, snapshot, emptySnapshot)
}

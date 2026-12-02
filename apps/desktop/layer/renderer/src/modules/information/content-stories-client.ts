import { useEntryStore } from "@follow/store/entry/store"
import { useWhoami } from "@follow/store/user/hooks"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import { z } from "zod"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"

import { ContentStoriesCache } from "./content-stories-cache"
import { readingRequest } from "./processing-reader-client"

export const contentStoriesResponseSchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      sourceKey: z.string(),
      story: z
        .object({
          id: z.string().startsWith("cts_"),
          title: z.string(),
          status: z.enum(["pending", "running", "ready", "failed"]),
          sourceCount: z.number().int().nonnegative(),
          revision: z.number().int().positive().nullable(),
        })
        .nullable(),
    }),
  ),
})
export const contentStoryDigestSchema = z.object({
  id: z.string().startsWith("cts_"),
  title: z.string(),
  status: z.literal("ready"),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  sentences: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      citations: z.array(
        z.object({
          itemId: z.string(),
          title: z.string(),
          url: z.string().nullable(),
          quote: z.string(),
        }),
      ),
    }),
  ),
  sources: z.array(
    z.object({
      id: z.string(),
      sourceKey: z.string(),
      title: z.string(),
      url: z.string().nullable(),
      publishedAt: z.string(),
    }),
  ),
  imagesVerified: z.literal(false),
})
export type ContentStoryDigest = z.infer<typeof contentStoryDigestSchema>

/** 详情只在展开时获取，服务端只读已发布的带引用文本。 */
export const loadContentStory = (storyId: string, signal: AbortSignal, revision?: number) =>
  readingRequest(
    `processing/content-stories/${encodeURIComponent(storyId)}${revision ? `?revision=${revision}` : ""}`,
    contentStoryDigestSchema,
    signal,
  )

/** 恢复只提交已发布版本的纠错，不生成正文；成功后让所有阅读投影重新读取。 */
export const restoreContentStorySource = async (
  storyId: string,
  itemId: string,
  revision: number,
  signal: AbortSignal,
) => {
  const result = await readingRequest(
    `processing/content-stories/${encodeURIComponent(storyId)}/sources/${encodeURIComponent(itemId)}/restore`,
    z.object({ restored: z.literal(true) }),
    signal,
    { revision },
  )
  window.dispatchEvent(new Event("processing-reading-invalidated"))
  return result
}

const clients = new Map<string, ContentStoriesCache>()
const noSubscribe = () => () => {}
const emptySnapshot = () => null
function clientFor(owner: string) {
  let client = clients.get(owner)
  if (!client) {
    client = new ContentStoriesCache(async (entries, signal) => {
      const response = await readingRequest(
        `processing/content-stories?entries=${encodeURIComponent(JSON.stringify(entries))}`,
        contentStoriesResponseSchema,
        signal,
      )
      return response.entries
    })
    clients.set(owner, client)
    if (clients.size > 2) clients.delete(clients.keys().next().value!)
  }
  return client
}

/** 与标签共享可见性范围，但保持独立读取缓存和身份，不影响旧综述链路。 */
export function useContentStory(entryId: string, visible = true) {
  const owner = useWhoami()?.id
  const sourceKey = useEntryStore((state) => {
    const entry = state.data[entryId]
    return entry?.inboxHandle
      ? `inbox/${entry.inboxHandle}`
      : entry?.feedId
        ? `feed/${entry.feedId}`
        : null
  })
  const entry = useMemo(() => (sourceKey ? { id: entryId, sourceKey } : null), [entryId, sourceKey])
  const client = useMemo(() => (owner && isLocalFoloHost() ? clientFor(owner) : null), [owner])
  const subscribe = useCallback(
    (listener: () => void) =>
      client && entry && visible ? client.subscribe(entry, listener) : noSubscribe(),
    [client, entry, visible],
  )
  const snapshot = useCallback(() => (client && entry ? client.get(entry) : null), [client, entry])
  return useSyncExternalStore(subscribe, snapshot, emptySnapshot)
}

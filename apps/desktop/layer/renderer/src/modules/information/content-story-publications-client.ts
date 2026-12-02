import { useCallback, useEffect, useRef, useState } from "react"
import { z } from "zod"

import type { GeneratedFeedQuery } from "./generated-feed-client"
import { generatedReaderItemSchema } from "./generated-feed-client"
import { readingRequest } from "./processing-reader-client"

export const contentStoryPublicationsSchema = z.object({
  items: z.array(generatedReaderItemSchema.options[0]),
  coverage: z.array(
    z.object({
      storyId: z.string().startsWith("cts_"),
      revision: z.number().int().positive(),
      title: z.string(),
      itemId: z.string(),
      sourceKey: z.string(),
      inputSeq: z.number().int().positive(),
    }),
  ),
})
export type ContentStoryPublications = z.infer<typeof contentStoryPublicationsSchema>

/** 后台只读取最新库存；是否应用到当前阅读列表由阅读快照决定。 */
export function useContentStoryPublications(
  owner: string | null,
  enabled: boolean,
  query: GeneratedFeedQuery | undefined,
) {
  // 完整轻量库存可同步已读和收藏，但这些状态变化不能移除正在阅读的行。
  const queryKey = JSON.stringify(
    query ? { ...query, unreadOnly: false, collectedOnly: false } : undefined,
  )
  const [state, setState] = useState<{
    owner: string
    queryKey: string
    value: ContentStoryPublications | null
    correction: number
  } | null>(null)
  const loadRef = useRef<(() => Promise<ContentStoryPublications | null>) | null>(null)
  const refresh = useCallback(async () => loadRef.current?.() ?? null, [])
  useEffect(() => {
    if (!enabled || !owner || !queryKey) {
      loadRef.current = null
      return
    }
    let active = true
    let controller: AbortController | undefined
    let correctionPending = false
    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const value = await readingRequest(
          `processing/content-stories/publications?query=${encodeURIComponent(queryKey)}`,
          contentStoryPublicationsSchema,
          signal,
        )
        if (!active || signal.aborted) return null
        const corrected = correctionPending
        correctionPending = false
        setState((previous) => ({
          owner,
          queryKey,
          value,
          correction:
            (previous?.owner === owner && previous.queryKey === queryKey
              ? previous.correction
              : 0) + Number(corrected),
        }))
        return value
      } catch {
        if (active && !signal.aborted)
          setState((previous) =>
            previous?.owner === owner && previous.queryKey === queryKey
              ? previous
              : { owner, queryKey, value: null, correction: 0 },
          )
        return null
      }
    }
    const correct = () => {
      correctionPending = true
      void load()
    }
    const poll = () => {
      void load()
    }
    loadRef.current = load
    void load()
    const timer = setInterval(poll, 60_000)
    window.addEventListener("processing-reading-invalidated", correct)
    window.addEventListener("processing-story-state-changed", poll)
    return () => {
      active = false
      controller?.abort()
      clearInterval(timer)
      loadRef.current = null
      window.removeEventListener("processing-reading-invalidated", correct)
      window.removeEventListener("processing-story-state-changed", poll)
    }
  }, [owner, enabled, queryKey])
  const current = enabled && state?.owner === owner && state.queryKey === queryKey ? state : null
  return {
    value: current?.value ?? null,
    ready: !!current || !enabled,
    correction: current?.correction ?? 0,
    refresh,
  }
}

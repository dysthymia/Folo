import { useCallback, useEffect, useRef, useState } from "react"
import { z } from "zod"

import { localAutomationChanged } from "~/modules/action/local-automation-events"

import type { GeneratedFeedQuery } from "./generated-feed-client"
import { generatedReaderItemSchema } from "./generated-feed-client"
import { readingRequest } from "./processing-reader-client"

const coverageFields = {
  revision: z.number().int().positive(),
  title: z.string(),
  itemId: z.string(),
  sourceKey: z.string(),
}
export const contentStoryPublicationsSchema = z.object({
  items: z.array(generatedReaderItemSchema.options[0]),
  coverage: z.array(
    z.union([
      z.object({
        ...coverageFields,
        storyId: z.string().startsWith("cts_"),
        inputSeq: z.number().int().positive(),
      }),
      // 汇总覆盖取自主题标签，不要求旧的处理输入序号。
      z.object({
        ...coverageFields,
        storyId: z.string().startsWith("ctr_"),
        inputSeq: z.number().int().positive().nullish(),
      }),
    ]),
  ),
})
export type ContentStoryPublications = z.infer<typeof contentStoryPublicationsSchema>
const publicationChangesSchema = z.union([
  z.object({ version: z.string(), unchanged: z.literal(true) }),
  contentStoryPublicationsSchema.extend({ version: z.string().optional() }),
])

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
    // 只在本账号和范围内携带已展示版本；旧后台返回完整数据时也能继续工作。
    let version = ""
    let lastValue: ContentStoryPublications | null = null
    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const response = await readingRequest(
          `processing/content-stories/publications?query=${encodeURIComponent(queryKey)}&version=${encodeURIComponent(version)}`,
          publicationChangesSchema,
          signal,
        )
        if (!active || signal.aborted) return null
        if ("unchanged" in response) {
          if (!correctionPending || !lastValue) return lastValue
        } else {
          version = response.version ?? ""
          lastValue = { items: response.items, coverage: response.coverage }
        }
        const value = lastValue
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
      poll()
    }
    const poll = () => {
      if (document.visibilityState !== "hidden") void load()
    }
    loadRef.current = load
    poll()
    const timer = setInterval(poll, 60_000)
    window.addEventListener("processing-reading-invalidated", correct)
    window.addEventListener("processing-story-state-changed", poll)
    window.addEventListener(localAutomationChanged, correct)
    document.addEventListener("visibilitychange", poll)
    return () => {
      active = false
      controller?.abort()
      clearInterval(timer)
      loadRef.current = null
      window.removeEventListener("processing-reading-invalidated", correct)
      window.removeEventListener("processing-story-state-changed", poll)
      window.removeEventListener(localAutomationChanged, correct)
      document.removeEventListener("visibilitychange", poll)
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

import {
  entryProcessingSignalsSchema,
  semanticEntitySchema,
  semanticTagIdSchema,
  tagAssessmentSchema,
  xDimMatchSchema,
} from "@follow/information-core"
import { getEntry } from "@follow/store/entry/getter"
import { useWhoami } from "@follow/store/user/hooks"
import { useCallback, useEffect, useSyncExternalStore } from "react"
import { z } from "zod"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"

import type {
  ProcessingEntryIdentity,
  ProcessingEntryResult,
} from "./processing-entry-result-match"
import {
  buildProcessingEntryLookup,
  hasProcessingEntry,
  processingEntryCandidates,
  resolveProcessingEntryResult,
} from "./processing-entry-result-match"
import { readingRequest, ReadingRequestError } from "./processing-reader-client"

const fullResultIndexSchema = z.object({
  version: z.string().optional(),
  processed: z
    .array(
      z.object({
        itemId: z.string(),
        sourceKey: z.string(),
        sourceId: z.string().nullable(),
      }),
    )
    .optional(),
  results: z.array(
    z.object({
      ...entryProcessingSignalsSchema.shape,
      itemId: z.string(),
      sourceKey: z.string(),
      sourceId: z.string().nullable(),
      inputSeq: z.number().int().positive(),
      decisionId: z.string(),
      contentVersion: z.string(),
      releaseVersion: z.number().int().positive(),
      semanticTags: z.array(semanticTagIdSchema).optional(),
      // 保留原始状态、置信度与定义版本，供本地标签条件按用户阈值匹配。
      semanticAssessments: z.array(tagAssessmentSchema).optional(),
      // 实体随当前正文的批量投影返回，避免列表逐条读取详情。
      semanticEntities: z.array(semanticEntitySchema).optional(),
      xDimMatches: z.array(xDimMatchSchema).optional(),
      xDimBodyHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
      xDimOnly: z.literal(true).optional(),
    }),
  ),
})

// 旧服务继续返回完整索引，新服务可只确认客户端版本仍有效。
const resultIndexSchema = z.union([
  z.object({ version: z.string(), unchanged: z.literal(true) }),
  fullResultIndexSchema,
])

// 各条目独立保存索引；旧服务即使返回全量也只替换本次明确请求的条目。
type CachedEntry = {
  results: ReturnType<typeof buildProcessingEntryLookup<ProcessingEntryResult>>
  processed: ReturnType<typeof buildProcessingEntryLookup<ProcessingEntryIdentity>> | null
}
const cache = new Map<string, CachedEntry>()
const versions = new Map<string, string>()
const subscribers = new Map<string, Set<() => void>>()
let ownerId: string | null = null
let generation = 0
let controller: AbortController | null = null
let interval: ReturnType<typeof setInterval> | null = null
let scheduled = false
let activeRun: object | null = null
let pending = false

const emitAll = () =>
  subscribers.forEach((listeners) => listeners.forEach((listener) => listener()))
const reset = (nextOwner: string | null) => {
  generation++
  controller?.abort()
  controller = null
  activeRun = null
  ownerId = nextOwner
  cache.clear()
  versions.clear()
  emitAll()
}

// 只淘汰不再订阅的旧条目；淘汰后清除范围版本，避免对缺失数据收到 unchanged。
const trimCache = () => {
  for (const id of cache.keys()) {
    if (cache.size <= 2000) break
    if (subscribers.has(id)) continue
    cache.delete(id)
    versions.clear()
  }
}

const applyResponse = (ids: readonly string[], response: z.infer<typeof fullResultIndexSchema>) => {
  const wanted = new Set(ids)
  const byItem = new Map<string, ProcessingEntryResult[]>()
  const processedByItem = new Map<string, ProcessingEntryIdentity[]>()
  for (const item of response.results) {
    if (!wanted.has(item.itemId)) continue
    const previous = cache
      .get(item.itemId)
      ?.results.get(item.itemId)
      ?.get(item.sourceId ?? "")
      ?.find(
        (candidate) =>
          candidate.sourceKey === item.sourceKey &&
          JSON.stringify(candidate) === JSON.stringify(item),
      )
    const entries = byItem.get(item.itemId) ?? []
    entries.push(previous ?? item)
    byItem.set(item.itemId, entries)
  }
  for (const item of response.processed ?? []) {
    if (!wanted.has(item.itemId)) continue
    const entries = processedByItem.get(item.itemId) ?? []
    entries.push(item)
    processedByItem.set(item.itemId, entries)
  }
  for (const id of ids) {
    const next: CachedEntry = {
      results: buildProcessingEntryLookup(byItem.get(id) ?? []),
      processed: response.processed
        ? buildProcessingEntryLookup(processedByItem.get(id) ?? [])
        : null,
    }
    cache.delete(id)
    cache.set(id, next)
    subscribers.get(id)?.forEach((listener) => listener())
  }
  trimCache()
}

// 每次读取当前页面状态，避免异步等待期间沿用过期的可见性判断。
const pageVisible = () => document.visibilityState !== "hidden"

// 同一微任务内合并挂载；批次串行执行，范围变化在当前请求完成后重新汇总。
const scheduleRefresh = () => {
  if (activeRun) {
    pending = true
    return
  }
  if (scheduled) return
  scheduled = true
  void Promise.resolve().then(() => {
    scheduled = false
    void refresh()
  })
}

const refresh = async () => {
  if (!ownerId || !isLocalFoloHost() || activeRun || !pageVisible() || !subscribers.size) return
  const run = {}
  activeRun = run
  pending = false
  const requestOwner = ownerId
  const requestGeneration = generation
  const ids = [...subscribers.keys()].sort()
  try {
    for (let offset = 0; offset < ids.length; offset += 100) {
      if (generation !== requestGeneration || !pageVisible()) break
      // 请求开始前移除已卸载的条目；在途请求则允许完成并缓存结果。
      const batch = ids.slice(offset, offset + 100).filter((id) => subscribers.has(id))
      if (!batch.length) continue
      const scope = JSON.stringify(batch)
      const version = versions.get(scope)
      const path = `processing/entry-results?entries=${encodeURIComponent(scope)}${version === undefined ? "" : `&version=${encodeURIComponent(version)}`}`
      const request = new AbortController()
      controller = request
      try {
        const response = await readingRequest(path, resultIndexSchema, request.signal)
        if (request.signal.aborted || generation !== requestGeneration || ownerId !== requestOwner)
          break
        if ("unchanged" in response) continue
        if (response.version === undefined) versions.delete(scope)
        else {
          versions.delete(scope)
          versions.set(scope, response.version)
          if (versions.size > 2000) versions.delete(versions.keys().next().value!)
        }
        applyResponse(batch, response)
      } catch (error: unknown) {
        if (request.signal.aborted || generation !== requestGeneration || ownerId !== requestOwner)
          break
        if (error instanceof ReadingRequestError && error.kind === "authorization") {
          // 授权失败清除全部账号数据，保留账号与订阅以便之后重试。
          cache.clear()
          versions.clear()
          emitAll()
          break
        }
        // 暂时错误保留上次确认的数据；其余批次仍可继续。
      } finally {
        if (controller === request) controller = null
      }
    }
  } finally {
    if (activeRun === run) {
      activeRun = null
      if (pending || generation !== requestGeneration) scheduleRefresh()
    }
  }
}

const subscribeEntry = (id: string, listener: () => void) => {
  let listeners = subscribers.get(id)
  const firstForEntry = !listeners
  if (!listeners) subscribers.set(id, (listeners = new Set()))
  listeners.add(listener)
  if (!interval) {
    interval = setInterval(scheduleRefresh, 60_000)
    window.addEventListener("processing-reading-invalidated", invalidate)
    document.addEventListener("visibilitychange", onVisibilityChange)
  }
  if (firstForEntry) scheduleRefresh()
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      subscribers.delete(id)
      if (activeRun) pending = true
      trimCache()
    }
    if (!subscribers.size) {
      if (interval) clearInterval(interval)
      interval = null
      controller?.abort()
      controller = null
      activeRun = null
      generation++
      window.removeEventListener("processing-reading-invalidated", invalidate)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }
}

// 页面重新可见时补一次刷新，与其他触发共享请求去重。
const onVisibilityChange = () => {
  if (document.visibilityState === "visible") scheduleRefresh()
}

// 人工纠错立即失效当前标签与决定指针，不等待下一轮定时刷新。
const invalidate = () => {
  reset(ownerId)
  scheduleRefresh()
}

function useResultOwner() {
  const user = useWhoami()
  const userId = user?.id ?? null
  useEffect(() => {
    if (ownerId !== userId) {
      reset(userId)
      scheduleRefresh()
    }
  }, [userId])
  return userId
}

function entrySourceIds(entryId: string): string[] | null {
  const entry = getEntry(entryId)
  if (!entry) return null
  return [
    ...(entry.feedId ? [`feed/${entry.feedId}`] : []),
    ...(entry.inboxHandle ? [`inbox/${entry.inboxHandle}`] : []),
    ...(entry.sources ?? []).flatMap((source) =>
      source.startsWith("feed/") || source.startsWith("inbox/")
        ? [source]
        : source !== "feed"
          ? [`feed/${source}`]
          : [],
    ),
  ]
}

export function useProcessingEntryResult(
  entryId: string,
  includeXDimOnly = false,
): ProcessingEntryResult | null {
  const userId = useResultOwner()
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(entryId, listener),
    [entryId],
  )
  return useSyncExternalStore(
    subscribe,
    () => {
      const sources = entrySourceIds(entryId)
      if (ownerId !== userId || !sources) return null
      const entry = cache.get(entryId)
      if (!entry) return null
      const candidates = processingEntryCandidates(entry.results, entryId, sources)
      // 虚化专属记录只给原帖行，不能打开原有 AI 结果面板。
      return resolveProcessingEntryResult(
        includeXDimOnly ? candidates : candidates.filter((item) => !item.xDimOnly),
        entryId,
        sources,
      )
    },
    () => null,
  )
}

/** null 表示服务尚未确认状态，不能把加载失败误写成“未处理”。 */
export function useProcessingEntryStatus(entryId: string): boolean | null {
  const userId = useResultOwner()
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(entryId, listener),
    [entryId],
  )
  return useSyncExternalStore(
    subscribe,
    () => {
      const sources = entrySourceIds(entryId)
      if (ownerId !== userId || !isLocalFoloHost() || !sources) return null
      const entry = cache.get(entryId)
      if (!entry) return null
      // 旧后台仍能确认摘要变换已完成；其它条目等新状态索引到位后再判断。
      if (!entry.processed) {
        return hasProcessingEntry(
          processingEntryCandidates(entry.results, entryId, sources),
          entryId,
          sources,
        )
          ? true
          : null
      }
      return hasProcessingEntry(
        processingEntryCandidates(entry.processed, entryId, sources),
        entryId,
        sources,
      )
    },
    () => null,
  )
}

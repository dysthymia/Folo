import { useCollectionStore } from "@follow/store/collection/store"
import { useEntryStore } from "@follow/store/entry/store"
import type { UseEntriesReturn } from "@follow/store/entry/types"
import { useAtomValue } from "jotai"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { timelineContentModeAtom } from "~/modules/entry-column/atoms/processing-timeline"

import { useContentStoryPublications } from "./content-story-publications-client"
import type { GeneratedReaderItem } from "./generated-feed-client"
import { generatedItemKey, isContentRoundup } from "./generated-feed-identity"
import {
  mergeNativeTimelineItems,
  sortTimelineItems,
  timelinePosition,
  timelineStreamEnd,
} from "./native-timeline-items"
import type { TimelineFrame } from "./native-timeline-snapshot"
import {
  appendTimelineFrame,
  applyTimelineProcessing,
  coveredTimelineEntryKeys,
  syncTimelineStates,
  timelineHasUpdates,
} from "./native-timeline-snapshot"
import { readerItemMatchesTarget } from "./reader-target"
import type { GeneratedReader } from "./use-generated-reader"

type Snapshot = {
  key: string
  frame: TimelineFrame
  fetchedTime?: number
  storySnapshot?: string
  append: number
  pages: number
  stories: number
  storyCursor: string | null
}
type RefreshTask = {
  key: string
  previousSnapshot: string | undefined
  inputsDone: boolean
  promise: Promise<void>
  done: () => void
}

/** 原文库存仅由主动刷新或翻页扩充；去重和相关综述持续更新。 */
export function useNativeTimelineOverlay(
  reader: GeneratedReader | null,
  entries: UseEntriesReturn & {
    paginationBoundary?: string
    paginationPageCount?: number
    rawEntryIds?: string[]
    isEntryHidden?: (id: string) => boolean
  },
): GeneratedReader | null {
  const data = useEntryStore((state) => state.data)
  const collections = useCollectionStore((state) => state.collections)
  const mode = useAtomValue(timelineContentModeAtom)
  const enabled = !!reader?.active && !!reader.nativeTimeline
  const query = reader?.query
  const sortOrder = query?.sortOrder ?? "desc"
  const scopedSource = query?.sourceKeys?.length === 1 ? query.sourceKeys[0] : undefined
  const listSource = scopedSource?.startsWith("list/") ? scopedSource : undefined
  const publications = useContentStoryPublications(reader?.owner ?? null, enabled, query)
  const refreshPublications = publications.refresh
  const key = JSON.stringify([reader?.owner, reader?.queryKey ?? reader?.query, mode])
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [append, setAppend] = useState(0)
  const [refreshSignal, setRefreshSignal] = useState(0)
  const pagingRef = useRef(false)
  const lastAutoPageRef = useRef<string | null>(null)
  const refreshTaskRef = useRef<RefreshTask | null>(null)
  const inventory = useMemo(
    () =>
      !enabled
        ? []
        : (entries.rawEntryIds ?? entries.entriesIds).flatMap((id): TimelineFrame["inventory"] => {
            const entry = data[id]
            return entry
              ? [
                  {
                    kind: "entry",
                    origin: "original",
                    id,
                    // 列表条件按列表身份建立覆盖；SDK 的条目仍保留实际 Feed 身份。
                    sourceKey:
                      listSource ??
                      (entry.inboxHandle ? `inbox/${entry.inboxHandle}` : `feed/${entry.feedId}`),
                    inputSeq: null,
                    decisionId: null,
                    storyIds: [],
                    title: entry.title ?? "",
                    summary: entry.description ?? "",
                    publishedAt: entry.publishedAt.toISOString(),
                    read: entry.read === true,
                    collected: !!collections[id],
                    materialCount: 1,
                    topics: [],
                  },
                ]
              : []
          }),
    [enabled, entries.rawEntryIds, entries.entriesIds, data, collections, listSource],
  )
  const publishedById = useMemo(
    () => new Map(publications.value?.items.map((item) => [item.storyId, item])),
    [publications.value],
  )
  const coverage = useMemo(
    () => (mode === "processed" ? (publications.value?.coverage ?? []) : []),
    [mode, publications.value],
  )
  // 首次固定库存只应用已有的综述覆盖，汇总等双流共同确认卡片可达后再隐藏。
  const covered = useMemo(() => coveredTimelineEntryKeys(coverage), [coverage])
  const visibleIds = useMemo(() => new Set(entries.entriesIds), [entries.entriesIds])
  const originals = useMemo(
    () => inventory.filter((item) => visibleIds.has(item.id)),
    [inventory, visibleIds],
  )
  const uncoveredOriginals = useMemo(
    () => originals.filter((item) => !covered.has(generatedItemKey(item))),
    [originals, covered],
  )
  const pageStories = useMemo(
    () =>
      reader?.failed || !reader?.page ? [] : reader.items.filter((item) => item.kind === "story"),
    [reader?.failed, reader?.page, reader?.items],
  )
  const collectionOnly = query?.collectedOnly || query?.mode === "collections"
  const canAddStory = useCallback(
    // 收藏状态缺失时，综述不属于收藏筛选结果。
    (item: GeneratedReaderItem) =>
      (!query?.unreadOnly || !item.read) && (!collectionOnly || item.collected === true),
    [query?.unreadOnly, collectionOnly],
  )
  const originalBoundary = entries.paginationBoundary ?? inventory.at(-1)?.publishedAt
  const storySnapshot = reader?.failed ? undefined : reader?.page?.snapshotId
  const storyCursor = reader?.failed ? null : (reader?.page?.nextCursor ?? null)
  const storyHasNext = !!reader?.page && !reader.failed && reader.hasNextPage
  const liveFrame = useMemo<TimelineFrame>(() => {
    const originalEnd = timelineStreamEnd(entries.hasNextPage, originalBoundary, sortOrder)
    const storyEnd = timelineStreamEnd(storyHasNext, pageStories.at(-1)?.publishedAt, sortOrder)
    const end = Math.min(originalEnd, storyEnd)
    const merged = mergeNativeTimelineItems({
      originals: uncoveredOriginals,
      stories: pageStories,
      originalHasNext: entries.hasNextPage,
      storyHasNext,
      originalBoundary,
      sortOrder,
    })
    const existing = new Set(pageStories.map((item) => item.storyId))
    const added =
      publications.value?.items.filter(
        (item) =>
          !existing.has(item.storyId) &&
          timelinePosition(item.publishedAt, sortOrder) <= end &&
          canAddStory(item),
      ) ?? []
    return {
      items: added.length ? sortTimelineItems([...merged, ...added], sortOrder) : merged,
      inventory,
      originalEnd,
      storyEnd,
    }
  }, [
    entries.hasNextPage,
    originalBoundary,
    sortOrder,
    storyHasNext,
    pageStories,
    uncoveredOriginals,
    inventory,
    publications.value,
    canAddStory,
  ])
  const pages = entries.paginationPageCount ?? 0
  const stories = reader?.items.length ?? 0
  const current = snapshot?.key === key ? snapshot : null
  const readRoundupsInRange = useMemo(() => {
    if (!current || mode !== "processed" || !query?.unreadOnly || collectionOnly) return []
    // 汇总与原文的读态独立同步；覆盖仍随规则、搜索范围和当前双流页尾变化。
    const end = Math.min(current.frame.originalEnd, current.frame.storyEnd)
    return (
      publications.value?.items.filter(
        (item) =>
          isContentRoundup(item.storyId) &&
          item.read === true &&
          timelinePosition(item.publishedAt, sortOrder) <= end,
      ) ?? []
    )
  }, [current, mode, query?.unreadOnly, collectionOnly, publications.value, sortOrder])
  const processedFrame = useMemo(() => {
    if (!current) return null
    const rawIds = new Set(entries.rawEntryIds ?? entries.entriesIds)
    return applyTimelineProcessing(current.frame, {
      stories: [...publishedById.values()],
      coverage,
      readRoundupsInRange,
      authoritative: publications.value !== null,
      isEntryHidden: entries.isEntryHidden ?? ((id) => rawIds.has(id) && !visibleIds.has(id)),
      sortOrder,
      canAddStory,
    })
  }, [
    current,
    entries.rawEntryIds,
    entries.entriesIds,
    entries.isEntryHidden,
    visibleIds,
    publishedById,
    publications.value,
    coverage,
    readRoundupsInRange,
    sortOrder,
    canAddStory,
  ])
  const states = useMemo(() => {
    const result = new Map<
      string,
      Partial<Pick<GeneratedReaderItem, "read" | "collected" | "collectedAt">>
    >()
    // 按身份索引读态，避免每一行都重新线性查找综述。
    const readerStories = new Map(
      reader?.items.filter((item) => item.kind === "story").map((item) => [item.storyId, item]),
    )
    for (const item of processedFrame?.items ?? []) {
      if (item.kind === "entry") {
        const entry = data[item.id]
        if (entry)
          result.set(generatedItemKey(item), {
            read: entry.read === true,
            collected: !!collections[item.id],
          })
      } else {
        const cached = readerStories.get(item.storyId)
        const same = cached?.revision === item.revision ? cached : publishedById.get(item.storyId)
        if (same?.kind === "story" && same.revision === item.revision)
          result.set(generatedItemKey(item), {
            read: same.read,
            collected: same.collected,
            collectedAt: same.collectedAt,
          })
        const deep = reader?.deepState
        if (
          reader &&
          deep?.storyId === item.storyId &&
          readerItemMatchesTarget(item, reader.target)
        ) {
          // 深链状态读取最新版本，不把它的已读同步到另一个冻结版本。
          if (!isContentRoundup(item.storyId))
            result.set(generatedItemKey(item), {
              read: reader.selectedRead,
              collected: reader.selectedCollected,
            })
          else
            result.set(generatedItemKey(item), {
              ...result.get(generatedItemKey(item)),
              ...(deep.revision === item.revision ? { read: deep.read } : {}),
              collected: deep.collected,
            })
        }
      }
    }
    return result
  }, [processedFrame, data, collections, reader, publishedById])
  const frame = processedFrame ? syncTimelineStates(processedFrame, states) : null
  const ready =
    enabled && !entries.isLoading && publications.ready && (!reader?.loading || reader.failed)
  useLayoutEffect(() => {
    if (!enabled) {
      if (snapshot) setSnapshot(null)
      // 停用投影也结束该范围的主动刷新，避免按钮一直等待。
      const pending = refreshTaskRef.current
      if (pending) {
        refreshTaskRef.current = null
        pending.done()
      }
      return
    }
    const task = refreshTaskRef.current
    const newPage =
      reader?.failed ||
      (!reader?.loading && !!reader?.page && reader.page.snapshotId !== task?.previousSnapshot)
    const refreshed = task?.key === key && task.inputsDone && newPage
    // 空列表没有需要固定的阅读位置；后台首屏替换空缓存时，页数和分页游标可能都没变。
    const replacedEmpty =
      current &&
      !frame?.items.length &&
      !task &&
      ((entries.fetchedTime !== undefined && entries.fetchedTime !== current.fetchedTime) ||
        (storySnapshot !== undefined && storySnapshot !== current.storySnapshot))
    if (ready && (!current || refreshed || replacedEmpty)) {
      lastAutoPageRef.current = null
      setSnapshot({
        key,
        frame: liveFrame,
        fetchedTime: entries.fetchedTime,
        storySnapshot,
        append,
        pages,
        stories,
        storyCursor,
      })
      if (refreshed) {
        refreshTaskRef.current = null
        task.done()
      }
      return
    }
    if (!current || !frame) return
    // React 查询通知可能晚于 Promise 完成，各流以实际推进的页数或游标为准。
    const originalAdvanced =
      pages > current.pages ||
      (entries.paginationPageCount === undefined &&
        current.append !== append &&
        liveFrame.originalEnd > current.frame.originalEnd)
    const storyAdvanced = stories > current.stories || storyCursor !== current.storyCursor
    if (originalAdvanced || storyAdvanced) {
      const appended = appendTimelineFrame(
        frame,
        liveFrame,
        pageStories,
        sortOrder,
        originalAdvanced,
        storyAdvanced,
      )
      setSnapshot({
        ...current,
        frame: appended,
        append,
        pages,
        stories,
        storyCursor,
      })
      return
    }
    // 接纳新综述时记住它的时间位置；之后的修订仍更新这一行，即使生成时间已超出页尾。
    const membersChanged =
      frame.items.length !== current.frame.items.length ||
      frame.items.some(
        (item, index) => generatedItemKey(item) !== generatedItemKey(current.frame.items[index]!),
      )
    if (
      membersChanged ||
      pages !== current.pages ||
      stories !== current.stories ||
      append !== current.append
    )
      setSnapshot({
        ...current,
        frame,
        append,
        pages,
        stories,
      })
  }, [
    enabled,
    key,
    ready,
    reader?.loading,
    reader?.failed,
    reader?.page,
    current,
    frame,
    snapshot,
    liveFrame,
    pageStories,
    sortOrder,
    append,
    pages,
    stories,
    storyCursor,
    refreshSignal,
    entries.fetchedTime,
    entries.paginationPageCount,
    storySnapshot,
  ])
  useEffect(
    () => () => {
      const task = refreshTaskRef.current
      if (task?.key === key) {
        refreshTaskRef.current = null
        task.done()
      }
    },
    [key],
  )
  const fetchPages = useCallback(
    async (originals: boolean, stories: boolean) => {
      if (pagingRef.current) return
      pagingRef.current = true
      try {
        await Promise.allSettled([
          originals && entries.hasNextPage && !entries.isFetchingNextPage
            ? entries.fetchNextPage()
            : undefined,
          stories && reader?.hasNextPage && !reader.failed ? reader.loadMore() : undefined,
        ])
      } finally {
        pagingRef.current = false
        setAppend((value) => value + 1)
      }
    },
    [entries, reader],
  )
  const loadMore = useCallback(() => fetchPages(true, true), [fetchPages])
  const refresh = useCallback(() => {
    if (refreshTaskRef.current?.key === key) return refreshTaskRef.current.promise
    let done!: () => void
    const promise = new Promise<void>((resolve) => {
      done = resolve
    })
    const task: RefreshTask = {
      key,
      previousSnapshot: reader?.page?.snapshotId,
      inputsDone: false,
      promise,
      done,
    }
    refreshTaskRef.current = task
    // 先显式请求两个库存，等新综述快照和官方首屏都完成后再一次替换成员。
    reader?.refresh()
    void Promise.allSettled([entries.refetch(), refreshPublications()]).then(() => {
      if (refreshTaskRef.current !== task) return
      task.inputsDone = true
      setRefreshSignal((value) => value + 1)
    })
    return promise
  }, [key, reader, entries, refreshPublications])
  const hasNextPage = entries.hasNextPage || storyHasNext
  // 以折叠和去重后的可见行判断首屏是否填满；有后续页时不能先显示「全部已读」。
  const fillingEmpty = !!frame && frame.items.length === 0 && hasNextPage && !entries.error
  useEffect(() => {
    if (
      !fillingEmpty ||
      !current ||
      !frame ||
      !ready ||
      pagingRef.current ||
      refreshTaskRef.current
    )
      return
    // 两条流共用时间边界。只翻限制当前可见范围的一侧，避免把另一侧的汇总全部取完。
    const originals = entries.hasNextPage && (!storyHasNext || frame.originalEnd <= frame.storyEnd)
    const stories = storyHasNext && (!entries.hasNextPage || frame.storyEnd <= frame.originalEnd)
    if ((originals && entries.isFetchingNextPage) || (stories && reader?.isFetchingNextPage)) return
    // Promise 可能先于查询状态更新。每个实际游标只自动请求一次，手动刷新可重新尝试。
    const cursor = JSON.stringify([
      key,
      originals ? (Number.isFinite(frame.originalEnd) ? frame.originalEnd : current.pages) : null,
      stories ? current.storyCursor : null,
    ])
    if (lastAutoPageRef.current === cursor) return
    lastAutoPageRef.current = cursor
    void fetchPages(originals, stories)
  }, [
    fillingEmpty,
    current,
    frame,
    ready,
    key,
    entries.hasNextPage,
    entries.isFetchingNextPage,
    reader?.isFetchingNextPage,
    storyHasNext,
    fetchPages,
    append,
  ])
  if (!enabled || !reader) return reader
  const items = frame?.items ?? []
  const selected =
    items.find((item) => readerItemMatchesTarget(item, reader.target)) ?? reader.selected
  const currentRoundup = !!reader.storyId && isContentRoundup(reader.storyId) && !!reader.deepState
  return {
    ...reader,
    items,
    selected,
    // 汇总正文读取最新版本；工具栏匹配深链状态，列表本身继续使用各行版本。
    mutationTarget: currentRoundup ? reader.mutationTarget : (selected ?? reader.mutationTarget),
    selectedRead: currentRoundup ? reader.selectedRead : (selected?.read ?? reader.selectedRead),
    selectedCollected: currentRoundup
      ? reader.selectedCollected
      : (selected?.collected ?? reader.selectedCollected),
    updatesAvailable:
      !!frame && timelineHasUpdates(frame, originals, coverage, readRoundupsInRange),
    hasNextPage,
    loading:
      fillingEmpty ||
      (!items.length && entries.isFetching && !entries.error) ||
      (!current &&
        (entries.isLoading || !publications.ready || (reader.loading && !reader.failed))),
    isFetchingNextPage: entries.isFetchingNextPage || reader.isFetchingNextPage,
    loadMore,
    refresh,
  }
}

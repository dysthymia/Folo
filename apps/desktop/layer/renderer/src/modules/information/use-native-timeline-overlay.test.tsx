import type { UseEntriesReturn } from "@follow/store/entry/types"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryPublications } from "./content-story-publications-client"
import type { GeneratedFeedQuery, GeneratedReaderItem } from "./generated-feed-client"
import type { GeneratedReader } from "./use-generated-reader"
import { useNativeTimelineOverlay } from "./use-native-timeline-overlay"

const publications = vi.hoisted(() => ({
  value: null as ContentStoryPublications | null,
  mode: "processed",
  correction: 0,
  refresh: vi.fn(async () => null),
}))
vi.mock("./content-story-publications-client", () => ({
  useContentStoryPublications: () => ({ ...publications, ready: true }),
}))
vi.mock("jotai", async (original) => ({
  ...(await original<typeof import("jotai")>()),
  useAtomValue: () => publications.mode,
}))
const stores = vi.hoisted(() => ({
  data: {} as Record<
    string,
    {
      title: string
      description: string
      feedId: string
      inboxHandle?: string
      publishedAt: Date
      read: boolean
    }
  >,
  collections: {} as Record<string, { entryId: string }>,
}))
vi.mock("@follow/store/entry/store", () => ({
  useEntryStore: (selector: (state: { data: typeof stores.data }) => unknown) => selector(stores),
}))
vi.mock("@follow/store/collection/store", () => ({
  useCollectionStore: (selector: (state: { collections: typeof stores.collections }) => unknown) =>
    selector(stores),
}))

const date = (hour: number) => `2026-10-04T${String(hour).padStart(2, "0")}:00:00.000Z`
const story: Extract<GeneratedReaderItem, { kind: "story" }> = {
  kind: "story",
  origin: "generated",
  id: "story-row",
  storyId: "private-story",
  generatedFeedId: "generated:events",
  revision: 1,
  substantiveRevision: 1,
  title: "事件综述",
  summary: "摘要",
  publishedAt: date(11),
  updatedAt: date(11),
  read: false,
  collected: false,
  materialCount: 2,
  topics: [],
  sourceKeys: ["feed/source"],
  hasImportantUpdate: false,
}
const staleOriginal: Extract<GeneratedReaderItem, { kind: "entry" }> = {
  kind: "entry",
  origin: "original",
  id: "sdk-new",
  title: "服务中的过时条目",
  summary: "过时摘要",
  sourceKey: "feed/source",
  publishedAt: date(9),
  read: false,
  collected: false,
  materialCount: 1,
  topics: [],
  inputSeq: null,
  decisionId: null,
  storyIds: [],
}

// 只为投影所消费的字段构造完整 fixture，网络和身份动作都保留独立 spy。
function makeReader(overrides: Partial<GeneratedReader> = {}): GeneratedReader {
  return {
    active: true,
    nativeTimeline: true,
    owner: "owner",
    queryKey: "scope",
    query: { mode: "stories" },
    scope: { mode: "stories" },
    items: [story],
    target: { kind: "entry", entryId: "sdk-new" },
    selected: staleOriginal,
    mutationTarget: staleOriginal,
    selectedRead: false,
    selectedCollected: false,
    hasNextPage: false,
    loading: false,
    failed: false,
    page: {
      feed: { id: "generated:events", origin: "generated", title: "事件综述", private: true },
      snapshotId: "00000000-0000-4000-8000-000000000000",
      latestAvailable: false,
      total: 1,
      nextCursor: null,
      items: [story],
    },
    loadMore: vi.fn(async () => undefined),
    refresh: vi.fn(),
    selectItem: vi.fn(),
    mutateItem: vi.fn(),
    syncOriginalState: vi.fn(),
    ...overrides,
  } as GeneratedReader
}
function makeEntries(overrides: Partial<UseEntriesReturn> = {}): UseEntriesReturn {
  return {
    entriesIds: ["sdk-new", "sdk-old"],
    hasNext: false,
    hasNextPage: false,
    isLoading: false,
    isRefetching: false,
    isReady: true,
    isFetching: false,
    isFetchingNextPage: false,
    // 默认没有分页错误，与共享查询的返回结构保持一致。
    isFetchNextPageError: false,
    error: null,
    fetchNextPage: vi.fn(async () => undefined),
    refetch: vi.fn(async () => undefined),
    ...overrides,
  }
}
const host = document.createElement("div")
document.body.append(host)
const root = createRoot(host)
let projection: GeneratedReader | null = null
function Probe({
  reader,
  entries,
}: {
  reader: GeneratedReader | null
  entries: Parameters<typeof useNativeTimelineOverlay>[1]
}) {
  projection = useNativeTimelineOverlay(reader, entries)
  return null
}
async function render(reader = makeReader(), entries = makeEntries()) {
  stores.data = {
    "sdk-new": {
      title: "官方新条目",
      description: "官方摘要",
      feedId: "source",
      publishedAt: new Date(date(12)),
      read: true,
    },
    "sdk-old": {
      title: "官方旧条目",
      description: "旧摘要",
      feedId: "source",
      publishedAt: new Date(date(10)),
      read: false,
    },
  }
  stores.collections = { "sdk-new": { entryId: "sdk-new" } }
  await act(() => root.render(<Probe reader={reader} entries={entries} />))
  return projection!
}
afterEach(async () => {
  publications.value = null
  publications.mode = "processed"
  publications.correction = 0
  publications.refresh.mockClear()
  await act(() => root.render(null))
  projection = null
})

// 混合时间线必须保留 SDK 全集及各自游标，不能从服务库存或失败状态推断官方全集。
describe("原生时间线双流投影", () => {
  it("新综述替代成功覆盖的原文，原始模式和恢复后保留原文", async () => {
    const published = { ...story, id: "cts_new", storyId: "cts_new" }
    publications.value = {
      items: [published],
      coverage: [
        {
          storyId: published.storyId,
          revision: 1,
          title: published.title,
          itemId: "sdk-new",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    await render()
    expect(projection?.items.map((item) => item.id)).toEqual(["story-row", "cts_new", "sdk-old"])
    publications.mode = "original"
    await render()
    expect(projection?.items.some((item) => item.id === "sdk-new")).toBe(true)
    publications.mode = "processed"
    publications.value = { items: [published], coverage: [] }
    await render()
    expect(projection?.items.some((item) => item.id === "sdk-new")).toBe(true)
  })
  it("仅未读过滤掉综述仍保留覆盖，同id不同来源不隐藏", async () => {
    publications.value = {
      items: [],
      coverage: [
        {
          storyId: "cts_absent",
          revision: 1,
          title: "不可见综述",
          itemId: "sdk-new",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    await render()
    expect(projection?.items.some((item) => item.id === "sdk-new")).toBe(false)
    publications.correction++
    publications.value = {
      items: [{ ...story, id: "cts_new", storyId: "cts_new" }],
      coverage: [
        {
          storyId: "cts_new",
          revision: 1,
          title: "另一来源",
          itemId: "sdk-new",
          sourceKey: "feed/other",
          inputSeq: 1,
        },
      ],
    }
    await render()
    expect(projection?.items.some((item) => item.id === "sdk-new")).toBe(true)
  })
  it("服务未采集的 SDK 条目仍保留，并按时间插入 Story", async () => {
    const result = await render()
    expect(result.items.map((item) => item.id)).toEqual(["sdk-new", "story-row", "sdk-old"])
    expect(result.selected).toMatchObject({
      id: "sdk-new",
      title: "官方新条目",
      read: true,
      collected: true,
    })
    expect(result.selectedRead).toBe(true)
    expect(result.selectedCollected).toBe(true)
    expect(result.mutationTarget).toBe(result.selected)
  })
  it("服务原文缓存不覆盖 SDK 标题、时间、读态与收藏", async () => {
    const result = await render(makeReader({ items: [staleOriginal, story] }))
    expect(result.items[0]).toMatchObject({
      id: "sdk-new",
      publishedAt: date(12),
      read: true,
      collected: true,
    })
    expect(result.items.filter((item) => item.id === "sdk-new")).toHaveLength(1)
  })
  it("选中的 Story 继续使用 Story 自己的身份与状态", async () => {
    const result = await render(makeReader({ target: { kind: "story", storyId: story.storyId } }))
    expect(result.selected).toBe(story)
    expect(result.selectedRead).toBe(false)
    expect(result.selectedCollected).toBe(false)
  })
  it("服务失败保留普通条目和官方分页，不让服务 loading 卡住列表", async () => {
    const result = await render(
      makeReader({ failed: true, loading: true }),
      makeEntries({ hasNextPage: true }),
    )
    expect(result.items.map((item) => item.id)).toEqual(["sdk-new", "sdk-old"])
    expect(result.hasNextPage).toBe(true)
    expect(result.loading).toBe(false)
  })
  it.each(["sdk", "story"] as const)("%s 分页拒绝时另一个来源仍加载", async (side) => {
    const sdkLoad = vi.fn(async () => {
      if (side === "sdk") throw new Error("SDK 分页失败")
    })
    const storyLoad = vi.fn(async () => {
      if (side === "story") throw new Error("Story 分页失败")
    })
    const result = await render(
      makeReader({ hasNextPage: true, loadMore: storyLoad }),
      makeEntries({ hasNextPage: true, fetchNextPage: sdkLoad }),
    )
    await act(async () => {
      await result.loadMore()
    })
    expect(sdkLoad).toHaveBeenCalledOnce()
    expect(storyLoad).toHaveBeenCalledOnce()
  })
  it("非原生投影返回原 reader 本身", async () => {
    const reader = makeReader({ nativeTimeline: false })
    expect(await render(reader)).toBe(reader)
  })
  // 处理范围没有材料或产物时，当前官方范围的未处理条目与分页仍完整保留。
  it.each<GeneratedFeedQuery>([
    { mode: "stories", category: { view: "all", name: "AI" } },
    { mode: "stories", sourceKeys: ["feed/source"] },
  ])("空的处理范围 $mode 不撤掉官方未处理条目", async (scope) => {
    const reader = makeReader({
      scope,
      items: [],
      page: { ...makeReader().page!, total: 0, items: [] },
    })
    const result = await render(reader, makeEntries({ hasNextPage: true }))
    expect(result.items.map((item) => item.id)).toEqual(["sdk-new", "sdk-old"])
    expect(result.items.every((item) => item.kind === "entry" && item.inputSeq === null)).toBe(true)
    expect(result.selected?.title).toBe("官方新条目")
    expect(result.hasNextPage).toBe(true)
  })
  it.each([
    { sdkNext: true, storyNext: false, sdkLoading: false, storyLoading: false },
    { sdkNext: false, storyNext: true, sdkLoading: true, storyLoading: false },
    { sdkNext: true, storyNext: true, sdkLoading: false, storyLoading: true },
    { sdkNext: false, storyNext: false, sdkLoading: false, storyLoading: false },
  ])(
    "独立加载/分页状态保留所有未耗尽来源 $sdkNext/$storyNext",
    async ({ sdkNext, storyNext, sdkLoading, storyLoading }) => {
      const result = await render(
        makeReader({ hasNextPage: storyNext, loading: storyLoading }),
        makeEntries({ hasNextPage: sdkNext, isLoading: sdkLoading }),
      )
      expect(result.hasNextPage).toBe(sdkNext || storyNext)
      expect(result.loading).toBe(sdkLoading || storyLoading)
    },
  )
  it("SDK 正在分页时只继续 Story 分页，避免重复推进官方游标", async () => {
    const reader = makeReader({ hasNextPage: true })
    const entries = makeEntries({ hasNextPage: true, isFetchingNextPage: true })
    const result = await render(reader, entries)
    await act(async () => {
      await result.loadMore()
    })
    expect(entries.fetchNextPage).not.toHaveBeenCalled()
    expect(reader.loadMore).toHaveBeenCalledOnce()
    expect(result.hasNextPage).toBe(true)
  })
  it("新原文暂存，当前文章的综述发布、修订和覆盖立即更新", async () => {
    const reader = makeReader()
    const entries = makeEntries()
    await render(reader, entries)
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(14)) },
    }
    const updated = { ...story, revision: 2, title: "后台新修订" }
    publications.value = {
      items: [
        updated,
        { ...story, id: "cts_head", storyId: "cts_head", publishedAt: date(13) },
        { ...story, id: "cts_unrelated", storyId: "cts_unrelated", publishedAt: date(14) },
      ],
      coverage: [
        {
          storyId: "cts_head",
          revision: 1,
          title: "综述",
          itemId: "sdk-old",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    stores.data["sdk-old"] = { ...stores.data["sdk-old"]!, read: true }
    stores.collections = { ...stores.collections, "sdk-old": { entryId: "sdk-old" } }
    await act(() =>
      root.render(
        <Probe reader={reader} entries={{ ...entries, entriesIds: ["head", "sdk-new"] }} />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["cts_head", "sdk-new", "story-row"])
    expect(projection!.items.find((item) => item.id === "story-row")).toMatchObject({
      revision: 2,
      title: "后台新修订",
    })
    expect(projection!.items.some((item) => item.id === "sdk-old")).toBe(false)
    expect(projection!.updatesAvailable).toBe(true)
    expect(projection!.loading).toBe(false)
  })
  it("主动刷新等待官方首屏与新综述快照，完成后才应用新成员", async () => {
    let finish!: () => void
    const refetch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const reader = makeReader()
    const entries = makeEntries({ refetch })
    await render(reader, entries)
    const before = projection!.items.map((item) => item.id)
    publications.value = {
      items: [{ ...story, id: "cts_head", storyId: "cts_head", publishedAt: date(13) }],
      coverage: [],
    }
    let pending!: Promise<void>
    await act(() => {
      pending = projection!.refresh() as Promise<void>
    })
    expect(reader.refresh).toHaveBeenCalledOnce()
    expect(publications.refresh).toHaveBeenCalledOnce()
    let done = false
    void pending.then(() => {
      done = true
    })
    await act(() => {
      finish()
    })
    expect(done).toBe(false)
    expect(projection!.items.map((item) => item.id)).toEqual(before)
    await act(() =>
      root.render(
        <Probe
          reader={{ ...reader, page: { ...reader.page!, snapshotId: "new-snapshot" } }}
          entries={entries}
        />,
      ),
    )
    await pending
    expect(done).toBe(true)
    expect(projection!.items[0]!.id).toBe("cts_head")
    expect(projection!.updatesAvailable).toBe(false)
  })
  it("翻页仅追加更早内容，不能夹带后台新头条", async () => {
    const reader = makeReader()
    const entries = makeEntries({ hasNextPage: true })
    await render(reader, entries)
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(14)) },
      tail: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(8)) },
    }
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={{ ...entries, entriesIds: ["head", "sdk-new", "sdk-old", "tail"] }}
        />,
      ),
    )
    await act(async () => {
      await projection!.loadMore()
    })
    expect(projection!.items.map((item) => item.id)).toEqual([
      "sdk-new",
      "story-row",
      "sdk-old",
      "tail",
    ])
    expect(projection!.updatesAvailable).toBe(true)
  })
  it("人工恢复已加载的隐藏原文即时生效，但不加入后台头条", async () => {
    publications.value = {
      items: [],
      coverage: [
        {
          storyId: "cts_x",
          revision: 1,
          title: "综述",
          itemId: "sdk-old",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    const reader = makeReader()
    const entries = makeEntries()
    await render(reader, entries)
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row"])
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(14)) },
    }
    publications.value = { items: [], coverage: [] }
    publications.correction++
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={{ ...entries, entriesIds: ["head", "sdk-new", "sdk-old"] }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row", "sdk-old"])
  })
  it("切换账号或范围时不暴露旧快照", async () => {
    await render()
    await act(() =>
      root.render(
        <Probe
          reader={makeReader({ owner: "other", loading: true, page: null })}
          entries={makeEntries({ entriesIds: [], isLoading: true })}
        />,
      ),
    )
    expect(projection!.items).toEqual([])
    expect(projection!.loading).toBe(true)
  })
  it("分页渲染晚于请求完成通知时仍追加旧文章", async () => {
    const reader = makeReader()
    const entries = { ...makeEntries({ hasNextPage: true }), paginationPageCount: 1 }
    await render(reader, entries)
    await act(async () => {
      await projection!.loadMore()
    })
    stores.data = {
      ...stores.data,
      tail: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(8)) },
    }
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={
            {
              ...entries,
              entriesIds: ["sdk-new", "sdk-old", "tail"],
              paginationPageCount: 2,
            } as typeof entries
          }
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual([
      "sdk-new",
      "story-row",
      "sdk-old",
      "tail",
    ])
  })
  it("正序仅释放双流共同覆盖范围，迟到的官方第二页不会带入后台新缓存", async () => {
    const query = { mode: "stories", unreadOnly: true, sortOrder: "asc" } as const
    const first = makeReader({
      query,
      hasNextPage: true,
      page: { ...makeReader().page!, nextCursor: "story-next" },
    })
    const entries = {
      ...makeEntries({ entriesIds: ["sdk-old", "sdk-new"], hasNextPage: true }),
      paginationBoundary: date(12),
      paginationPageCount: 1,
    }
    await render(first, entries)
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-old", "story-row"])
    await act(async () => projection!.loadMore())

    // 快照中的原文先缓冲；晚到的综述页扩大共同范围而不接受后台提前出现的原文。
    const nextStory = { ...story, id: "story-next", storyId: "story-next", publishedAt: date(13) }
    const second = makeReader({ query, items: [story, nextStory] })
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(9)) },
      tail: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(13)) },
    }
    await act(() =>
      root.render(
        <Probe
          reader={second}
          entries={{ ...entries, entriesIds: ["head", "sdk-old", "sdk-new"] }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-old", "story-row", "sdk-new"])
    await act(() =>
      root.render(
        <Probe
          reader={second}
          entries={{
            ...entries,
            entriesIds: ["head", "sdk-old", "sdk-new", "tail"],
            paginationBoundary: date(13),
            paginationPageCount: 2,
          }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual([
      "sdk-old",
      "story-row",
      "sdk-new",
      "story-next",
      "tail",
    ])
    expect(projection!.updatesAvailable).toBe(true)
  })

  it("正序处理更新保持已发布综述位置，原文恢复仍受共同页尾限制", async () => {
    const hidden = new Set(["sdk-new"])
    const query = { mode: "stories", unreadOnly: true, sortOrder: "asc" } as const
    const reader = makeReader({
      query,
      hasNextPage: true,
      page: { ...makeReader().page!, nextCursor: "story-next" },
    })
    const entries = {
      ...makeEntries({ entriesIds: ["sdk-old"], hasNextPage: true }),
      rawEntryIds: ["sdk-old", "sdk-new"],
      paginationBoundary: date(12),
      paginationPageCount: 1,
      isEntryHidden: (id: string) => hidden.has(id),
    }
    await render(reader, entries)
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-old", "story-row"])
    const revised = { ...story, revision: 2, publishedAt: date(15), title: "原位更新" }
    const related = { ...story, id: "cts_related", storyId: "cts_related", publishedAt: date(10) }
    publications.value = {
      items: [revised, related],
      coverage: [
        {
          storyId: related.storyId,
          revision: 1,
          title: related.title,
          itemId: "sdk-old",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    hidden.clear()
    await act(() =>
      root.render(
        <Probe reader={reader} entries={{ ...entries, entriesIds: entries.rawEntryIds }} />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["cts_related", "story-row"])
    expect(projection!.items.at(-1)).toMatchObject({
      revision: 2,
      publishedAt: date(11),
      title: "原位更新",
    })
    expect(projection!.updatesAvailable).toBe(false)

    publications.value = {
      ...publications.value,
      items: [revised, { ...related, revision: 2, publishedAt: date(16), title: "关联综述新修订" }],
    }
    await act(() =>
      root.render(
        <Probe reader={reader} entries={{ ...entries, entriesIds: entries.rawEntryIds }} />,
      ),
    )
    expect(projection!.items[0]).toMatchObject({
      id: related.id,
      revision: 2,
      publishedAt: date(10),
      title: "关联综述新修订",
    })

    publications.value = { items: [revised], coverage: [] }
    await act(() =>
      root.render(
        <Probe
          reader={makeReader({ query })}
          entries={{ ...entries, entriesIds: entries.rawEntryIds }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-old", "story-row", "sdk-new"])
  })

  it("正序全隐藏原文页只发起一次自动翻页，通知迟到时仍展示新页", async () => {
    const reader = makeReader({ query: { mode: "stories", unreadOnly: true, sortOrder: "asc" } })
    const entries = {
      ...makeEntries({ entriesIds: [], hasNextPage: true }),
      rawEntryIds: ["sdk-old"],
      paginationBoundary: date(10),
      paginationPageCount: 1,
    }
    await render(reader, entries)
    expect(projection!.items).toEqual([])
    expect(entries.fetchNextPage).toHaveBeenCalledOnce()

    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={{
            ...entries,
            entriesIds: ["sdk-new"],
            rawEntryIds: ["sdk-old", "sdk-new"],
            paginationBoundary: date(12),
            paginationPageCount: 2,
          }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["story-row", "sdk-new"])
    expect(entries.fetchNextPage).toHaveBeenCalledOnce()
  })
  it("去重即时隐藏与恢复已加载原文，不依赖远程缓存仍保有该文章", async () => {
    const hidden = new Set<string>()
    const entries = { ...makeEntries(), isEntryHidden: (id: string) => hidden.has(id) }
    const reader = makeReader()
    await render(reader, entries)
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(14)) },
    }
    const latest = { ...entries, entriesIds: ["head"] }
    await act(() => root.render(<Probe reader={reader} entries={latest} />))
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row", "sdk-old"])
    hidden.add("sdk-old")
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={{ ...latest, isEntryHidden: (id: string) => hidden.has(id) }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row"])
    hidden.clear()
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={{ ...latest, isEntryHidden: (id: string) => hidden.has(id) }}
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row", "sdk-old"])
  })
  it("仅去重或综述更新不提示待刷新；选中的综述采用新修订", async () => {
    const reader = makeReader({ target: { kind: "story", storyId: story.storyId } })
    const entries = makeEntries()
    await render(reader, entries)
    publications.value = { items: [{ ...story, revision: 2, title: "新修订" }], coverage: [] }
    await act(() => root.render(<Probe reader={reader} entries={entries} />))
    expect(projection!.selected).toMatchObject({ revision: 2, title: "新修订" })
    expect(projection!.updatesAvailable).toBe(false)
  })
  it("原始模式保留原文；撤回已发布综述后恢复当前库存的来源", async () => {
    const published = { ...story, id: "cts_live", storyId: "cts_live" }
    const reader = makeReader()
    const entries = makeEntries()
    publications.value = {
      items: [published],
      coverage: [
        {
          storyId: published.storyId,
          revision: 1,
          title: published.title,
          itemId: "sdk-old",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    await render(reader, entries)
    publications.value = { items: [], coverage: [] }
    await act(() => root.render(<Probe reader={reader} entries={entries} />))
    expect(projection!.items.map((item) => item.id)).toEqual(["sdk-new", "story-row", "sdk-old"])
    expect(projection!.updatesAvailable).toBe(false)
    publications.mode = "original"
    publications.value = {
      items: [published],
      coverage: [
        {
          storyId: published.storyId,
          revision: 1,
          title: published.title,
          itemId: "sdk-old",
          sourceKey: "feed/source",
          inputSeq: 1,
        },
      ],
    }
    await act(() => root.render(<Probe reader={reader} entries={entries} />))
    expect(projection!.items.some((item) => item.id === "sdk-old")).toBe(true)
  })
  it("综述替代页尾原文后翻页，仍不放入后台新原文", async () => {
    const reader = makeReader({ items: [] })
    const entries = { ...makeEntries({ hasNextPage: true }), paginationPageCount: 1 }
    publications.value = {
      items: [{ ...story, id: "cts_live", storyId: "cts_live", publishedAt: date(15) }],
      coverage: ["sdk-new", "sdk-old"].map((id) => ({
        storyId: "cts_live",
        revision: 1,
        title: "综述",
        itemId: id,
        sourceKey: "feed/source",
        inputSeq: 1,
      })),
    }
    await render(reader, entries)
    stores.data = {
      ...stores.data,
      head: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(14)) },
      tail: { ...stores.data["sdk-old"]!, publishedAt: new Date(date(8)) },
    }
    await act(() =>
      root.render(
        <Probe
          reader={reader}
          entries={
            {
              ...entries,
              entriesIds: ["head", "sdk-new", "sdk-old", "tail"],
              paginationPageCount: 2,
            } as typeof entries
          }
        />,
      ),
    )
    expect(projection!.items.map((item) => item.id)).toEqual(["cts_live", "tail"])
  })
})

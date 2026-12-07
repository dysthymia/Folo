import { randomUUID } from "node:crypto"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ContentUnreadPrefetch } from "./content-unread-prefetch"
import type { FoloReader, Source, SourceEntry } from "./folo"
import { Store } from "./store"

const signal = new AbortController().signal
type PageOptions = Parameters<FoloReader["unreadPage"]>[1]
const start = Date.parse("2026-11-01T00:00:00Z")
const now = Date.parse("2026-11-28T00:00:00Z")
const sources: Source[] = [
  { id: "1", key: "feed/1", kind: "feed", title: "文章", view: 0, category: "AI" },
  { id: "2", key: "feed/2", kind: "feed", title: "社交", view: 1, category: "AI" },
  { id: "3", key: "feed/3", kind: "feed", title: "未授权", view: 0, category: "娱乐" },
]
const stores: Store[] = []
afterEach(() => stores.splice(0).forEach((store) => store.close()))

function fixture() {
  const store = new Store(":memory:")
  stores.push(store)
  store.bindOwner("owner")
  store.replaceSources(sources)
  const draft = store.automation.draft()
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          id: "tag",
          ownerId: "owner",
          name: "AI 分类标签",
          enabled: true,
          order: 0,
          version: 1,
          executionLocation: "processing_service",
          when: { anyOf: [{ allOf: [{ field: "category", operator: "eq", value: "AI" }] }] },
          actions: [
            { type: "ai_classify", engine: "content", tagIds: ["form:pure_entertainment"] },
          ],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  store.schedule.save(
    {
      scope: { mode: "rules" },
      sourceKeys: [],
      historySince: "2026-11-21T00:00:00Z",
      timeZone: "UTC",
      enabled: true,
    },
    0,
  )
  return store
}

const entry = (source: Source, id: string, offset: number): SourceEntry => ({
  id,
  sourceKey: source.key,
  feedId: source.id,
  title: `文章 ${id}`,
  url: null,
  publishedAt: new Date(start + offset).toISOString(),
  read: false,
  content: null,
  description: "报道",
})

describe("最早未读后台预取", () => {
  it("在汇总来源的既有分页内索取正文，其他来源仍走原分页，两者都只请求一次", async () => {
    const store = fixture()
    const draft = store.automation.draft()
    const social = { ...sources[1]!, category: "汇总来源" }
    store.replaceSources([sources[0]!, social, sources[2]!])
    const when = {
      anyOf: [
        { allOf: [{ field: "category" as const, operator: "eq" as const, value: "汇总来源" }] },
      ],
    }
    const saved = store.automation.saveDraft(
      {
        ...draft.config,
        rules: [
          ...draft.config.rules,
          {
            ...draft.config.rules[0]!,
            id: "roundup",
            order: 1,
            name: "事件汇总",
            when,
            actions: [{ type: "group_entries", engine: "content", scope: when }],
          },
        ],
      },
      draft.revision,
    )
    store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
    const unreadPage = vi.fn(async (group: readonly Source[], _page: PageOptions) => [
      entry(group[0]!, group[0]!.id, 10),
    ])
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    await prefetch.run(signal, now)
    expect(
      unreadPage.mock.calls.map(([group, page]) => [group[0]!.id, page.withContent]).sort(),
    ).toEqual([
      ["1", undefined],
      ["2", true],
    ])
  })

  it("隐藏的旧未读订阅不进入抓取范围，仍预取可见订阅", async () => {
    const store = fixture()
    const hidden = { ...sources[0]!, hideFromTimeline: true }
    const visible = { ...sources[1]!, hideFromTimeline: false }
    store.replaceSources([hidden, visible, sources[2]!])
    const unreadPage = vi.fn(async (_group: readonly Source[]) => [entry(visible, "visible", 10)])
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    expect(await prefetch.run(signal, now)).toEqual({ checked: 1, queued: 1 })
    // 标了隐藏的订阅即使匹配分类规则，也不应占用一次官方未读请求。
    expect(unreadPage.mock.calls.map(([group]) => group)).toEqual([[visible]])
    expect(store.contentTags.claim(now).map((job) => job.entry.id)).toEqual(["visible"])
  })

  it("跨阅读来源合并最早未读并在时刻重叠处正确翻页，跳过范围外的订阅", async () => {
    const store = fixture()
    const first = sources[0]!
    const second = sources[1]!
    const articleRows = Array.from({ length: 43 }, (_, i) => entry(first, `a${i}`, i * 10)).map(
      (item, i) =>
        i === 40 ? { ...item, publishedAt: new Date(start + 390).toISOString() } : item,
    )
    const socialRows = [entry(second, "early", 15), entry(second, "late", 600)]
    const unreadPage = vi.fn(
      async (group: readonly Source[], { cursor, limit, sortOrder }: PageOptions) =>
        (group[0]!.id === first.id ? articleRows : socialRows)
          .filter(
            (item) => cursor === undefined || Date.parse(item.publishedAt) > Date.parse(cursor),
          )
          .sort(
            (a, b) => (sortOrder === "desc" ? -1 : 1) * a.publishedAt.localeCompare(b.publishedAt),
          )
          .slice(0, limit),
    )
    const session = vi.fn(async () => ({ ownerId: "owner", expiresAt: null }))
    const prefetch = new ContentUnreadPrefetch(store, async () => ({ session, unreadPage }))
    expect(await prefetch.run(signal, now)).toEqual({ checked: 40, queued: 40 })
    expect(
      store.contentTags
        .query([socialRows[1]!, articleRows[39]!, articleRows[40]!])
        .map((item) => item.status),
    ).toEqual(["pending", "missing", "missing"])
    expect(
      store.contentTags
        .claim(now)
        .slice(0, 4)
        .map((job) => job.entry.id),
    ).toEqual(["a0", "a1", "early", "a2"])
    expect(await prefetch.run(signal, now + 1000)).toBeNull()
    expect(await prefetch.run(signal, now + 90_000)).toEqual({ checked: 5, queued: 5 })
    expect(
      store.contentTags
        .query([articleRows[39]!, articleRows[40]!, socialRows[1]!])
        .map((item) => item.status),
    ).toEqual(["pending", "pending", "pending"])
    expect(
      unreadPage.mock.calls.flatMap(([group]) => group.map((source) => source.id)),
    ).not.toContain("3")
    expect(
      unreadPage.mock.calls.filter(
        ([group, page]) => group[0]?.id === second.id && page.sortOrder !== "desc",
      ),
    ).toHaveLength(1)
  })

  it("同一发布时间超过一页时扩页，仍能取到重叠末尾与下一条", async () => {
    const store = fixture()
    const source = sources[0]!
    const tied = Array.from({ length: 45 }, (_, i) => entry(source, `same-${i}`, 10))
    const after = entry(source, "after", 11)
    const unreadPage = vi.fn(async (group: readonly Source[], { limit }: PageOptions) =>
      group[0]?.id === source.id ? [...tied, after].slice(0, limit) : [],
    )
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    expect(await prefetch.run(signal, now)).toEqual({ checked: 40, queued: 40 })
    expect(await prefetch.run(signal, now + 90_000)).toEqual({ checked: 6, queued: 6 })
    expect(
      unreadPage.mock.calls.some(
        ([group, page]) => group[0]?.id === source.id && page.limit === 100,
      ),
    ).toBe(true)
    expect(
      store.contentTags.query([...tied, after]).every(({ status }) => status === "pending"),
    ).toBe(true)
  })

  it("前面超过 120 条已有标签、失败或规则不匹配时，保留游标直到找到后续未读", async () => {
    const store = fixture()
    const source = sources[0]!
    const existing = Array.from({ length: 195 }, (_, i) => entry(source, `known-${i}`, i))
    const excluded = Array.from({ length: 25 }, (_, i) => entry(source, `excluded-${i}`, i + 195))
    const target = entry(source, "needs-tags", 221)
    const originalAllows = store.contentAutomation.allowsTagging.bind(store.contentAutomation)
    vi.spyOn(store.contentAutomation, "allowsTagging").mockImplementation(
      (item) => !item.id.startsWith("excluded-") && originalAllows(item),
    )
    store.contentTags.enqueue(existing, now)
    for (
      let jobs = store.contentTags.claim(now);
      jobs.length;
      jobs = store.contentTags.claim(now)
    ) {
      for (const job of jobs) {
        if (job.entry.id === "known-0") store.contentTags.finish(job, null)
        else store.contentTags.finish(job, [{ id: null, name: "已有标签" }])
      }
    }
    const unreadPage = vi.fn(
      async (group: readonly Source[], { cursor, limit, sortOrder }: PageOptions) => {
        if (group[0]!.id !== source.id) return []
        const rows = [...existing, ...excluded, target].filter(
          (item) => !cursor || item.publishedAt > cursor,
        )
        return (sortOrder === "desc" ? rows.reverse() : rows).slice(0, limit)
      },
    )
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    const rounds = []
    for (let i = 0; i < 4; i++) rounds.push(await prefetch.run(signal, now + i * 90_000))
    expect(rounds.reduce((total, round) => total + (round?.queued ?? 0), 0)).toBe(1)
    expect(store.contentTags.claim(now).map(({ entry }) => entry.id)).toEqual([target.id])
    expect(
      unreadPage.mock.calls.filter(
        ([group, page]) => group[0]?.id === source.id && !page.cursor && !page.sortOrder,
      ),
    ).toHaveLength(1)
    expect(
      store.contentTags.query([existing[0]!, excluded[0]!]).map(({ status }) => status),
    ).toEqual(["failed", "missing"])
  })

  it("跨视图提前扫描最新页，每轮最多先为八篇新入库文章留位", async () => {
    const store = fixture()
    const articles = Array.from({ length: 200 }, (_, i) => entry(sources[0]!, `old-${i}`, i))
    const fresh = Array.from({ length: 12 }, (_, i) => ({
      ...entry(sources[i < 4 ? 0 : 1]!, `fresh-${i}`, now - start - 1000 + i),
      insertedAt: new Date(now - 500 + i).toISOString(),
    }))
    const unreadPage = vi.fn(
      async (group: readonly Source[], { cursor, limit, sortOrder }: PageOptions) => {
        const key = group[0]!.key
        if (sortOrder === "desc") return fresh.filter((item) => item.sourceKey === key).reverse()
        if (key !== sources[0]!.key) return []
        return articles.filter((item) => !cursor || item.publishedAt > cursor).slice(0, limit)
      },
    )
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    expect(await prefetch.run(signal, now)).toEqual({ checked: 40, queued: 40 })
    expect(store.contentTags.query(fresh).every(({ status }) => status === "missing")).toBe(true)
    expect(await prefetch.run(signal, now + 90_000)).toEqual({ checked: 40, queued: 40 })
    expect(store.contentTags.query(fresh).map(({ status }) => status)).toEqual(
      fresh.map((_, i) => (i < 4 || i >= 8 ? "pending" : "missing")),
    )
    expect(
      store.contentTags.query([articles[71]!, articles[72]!]).map(({ status }) => status),
    ).toEqual(["pending", "missing"])
    const recentRequests = unreadPage.mock.calls.filter(([, page]) => page.sortOrder === "desc")
    expect(await prefetch.run(signal, now + 180_000)).toEqual({ checked: 40, queued: 40 })
    expect(store.contentTags.query(fresh).every(({ status }) => status === "pending")).toBe(true)
    expect(unreadPage.mock.calls.filter(([, page]) => page.sortOrder === "desc")).toEqual(
      recentRequests,
    )
  })

  it("库存满时不请求未读页，腾出名额后接着处理同一页余下的条目", async () => {
    const store = fixture()
    const source = sources[0]!
    const buffered = Array.from({ length: 119 }, (_, i) => entry(source, `buffered-${i}`, i + 5))
    store.contentTags.enqueue(buffered, now)
    const unread = [entry(source, "first", 1), entry(source, "second", 2)]
    const unreadPage = vi.fn(async (group: readonly Source[]) =>
      group[0]?.id === source.id ? unread : [],
    )
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    expect(await prefetch.run(signal, now)).toEqual({ checked: 1, queued: 1 })
    expect(store.contentTags.prefetchCapacity()).toBe(0)
    const requests = unreadPage.mock.calls.length
    expect(await prefetch.run(signal, now + 90_000)).toBeNull()
    expect(unreadPage).toHaveBeenCalledTimes(requests)
    const jobs = store.contentTags.claim(now)
    expect(jobs[0]?.entry.id).toBe("first")
    expect(store.contentTags.prefetchCapacity()).toBe(0)
    store.contentTags.finish(jobs[0]!, [{ id: null, name: "已处理" }])
    expect(await prefetch.run(signal, now + 180_000)).toEqual({ checked: 1, queued: 1 })
    expect(store.contentTags.query(unread).map(({ status }) => status)).toEqual([
      "ready",
      "pending",
    ])
    expect(store.contentTags.prefetchCapacity()).toBe(0)
  })

  it("多于四组时，分散原有的请求额度并轮到每组来源", async () => {
    const store = fixture()
    const feeds = [301, 101].flatMap((count, view) =>
      Array.from({ length: count }, (_, i) => {
        const id = `${view}-${String(i).padStart(3, "0")}`
        return { ...sources[view]!, id, key: `feed/${id}` }
      }),
    )
    store.replaceSources(feeds)
    const unreadPage = vi.fn(async (_group: readonly Source[], _page: PageOptions) => [])
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    const recent = () =>
      unreadPage.mock.calls
        .filter(([, page]) => page.sortOrder === "desc")
        .map(([group]) => group[0]!.id)
    // 第一轮仍优先最旧未读，之后每四轮最多四次最新页请求。
    await prefetch.run(signal, now)
    expect(recent()).toEqual([])
    for (let i = 1; i <= 4; i++) {
      await prefetch.run(signal, now + i * 90_000)
      expect(recent()).toHaveLength(i)
    }
    expect(
      recent()
        .slice(0, 2)
        .map((id) => id[0]),
    ).toEqual(["0", "1"])
    await prefetch.run(signal, now + 5 * 90_000)
    await prefetch.run(signal, now + 6 * 90_000)
    expect(new Set(recent()).size).toBe(6)
  })

  it("最旧未读处理后，新入库条目可使用同一轮余下的名额", async () => {
    const store = fixture()
    const old = entry(sources[0]!, "old", 5)
    const fresh = Array.from({ length: 12 }, (_, i) => ({
      ...entry(sources[1]!, `fresh-${i}`, now - start - 100 + i),
      insertedAt: new Date(now - 100 + i).toISOString(),
    }))
    const unreadPage = vi.fn(async ([source]: readonly Source[], page: PageOptions) =>
      page.sortOrder === "desc"
        ? source?.view === 1
          ? fresh
          : []
        : source?.view === 0
          ? [old]
          : [],
    )
    const reportTiming = vi.fn()
    const prefetch = new ContentUnreadPrefetch(
      store,
      async () => ({
        session: async () => ({ ownerId: "owner", expiresAt: null }),
        unreadPage,
      }),
      reportTiming,
    )
    expect(await prefetch.run(signal, now)).toEqual({ checked: 1, queued: 1 })
    expect(await prefetch.run(signal, now + 90_000)).toEqual({ checked: 12, queued: 12 })
    expect(store.contentTags.claim(now)[0]?.entry.id).toBe(old.id)
    expect(reportTiming).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reservedQueued: 8,
        oldestQueued: 0,
        spareQueued: 4,
        recentRemaining: 0,
      }),
    )
    expect(unreadPage.mock.calls.filter(([, page]) => page.sortOrder === "desc")).toHaveLength(2)
  })

  it("已预取的标签在原文详情到达后仍命中，全文签名可以继续更新", () => {
    const store = fixture()
    const original = entry(sources[0]!, "original", 10)
    expect(store.contentTags.prefetchUnread([original], now)).toEqual({ checked: 1, queued: 1 })
    const job = store.contentTags.claim(now)[0]!
    store.contentTags.finish(job, [{ id: null, name: "原文事件" }])
    const result = store.contentTags.enqueue(
      [{ ...original, content: "第一次打开后取回的详细材料", materialVersion: "complete" }],
      now,
    )
    expect(result[0]?.labels[0]?.name).toBe("原文事件")
    expect(store.contentTags.claim(now)).toEqual([])
  })
})

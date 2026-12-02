import { randomUUID } from "node:crypto"

import { afterEach, expect, it, vi } from "vitest"

import type { Source, SourceEntry } from "./folo"
import { isBlockedByRule, publishedBlockRules, scanRecentHiddenReads } from "./hidden-read-rules"
import { syncNewHiddenReads } from "./hidden-read-sync"
import { Store } from "./store"

const owner = "owner"
const started = Date.parse("2026-11-30T13:00:00Z")
const now = started + 120_000
const signal = new AbortController().signal
const hidden: Source = {
  key: "feed/h",
  id: "h",
  title: "隐藏源",
  kind: "feed",
  view: 0,
  category: "新闻",
  hideFromTimeline: true,
}
const visible: Source = {
  ...hidden,
  key: "feed/v",
  id: "v",
  title: "可见源",
  hideFromTimeline: false,
}
const stores: Store[] = []
afterEach(() => stores.splice(0).forEach((store) => store.close()))

function setup(mode: "block" | "dim" = "block", requiresBody = false) {
  const store = new Store(":memory:")
  stores.push(store)
  store.bindOwner(owner)
  store.replaceSources([hidden, visible])
  const draft = store.automation.draft()
  const rule = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          id: "filter",
          ownerId: owner,
          name: "屏蔽条目",
          enabled: true,
          order: 0,
          version: 1,
          executionLocation: "processing_service",
          when: {
            anyOf: [
              {
                allOf: [
                  requiresBody
                    ? { field: "entry_content", operator: "not_contains", value: "保留" }
                    : { field: "entry_title", operator: "contains", value: "屏蔽" },
                ],
              },
            ],
          },
          actions: [{ type: "local_filter", mode }],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(rule.revision, { mode: "future" }, randomUUID())
  store.schedule.save(
    {
      enabled: true,
      scope: { mode: "rules" },
      sourceKeys: [],
      historySince: "2026-11-01T00:00:00Z",
      timeZone: "UTC",
    },
    0,
  )
  store.hiddenRead.recentStart(owner, started)
  return store
}

const article = (
  source: Source,
  id: string,
  title: string,
  insertedAt: number | null = started + 1000,
): SourceEntry => ({
  id,
  sourceKey: source.key,
  title,
  url: null,
  // 抓到旧发布时间的新条目也应按真实入库时间计算。
  publishedAt: "2026-11-15T00:00:00Z",
  insertedAt: insertedAt === null ? null : new Date(insertedAt).toISOString(),
  read: false,
  content: null,
  description: "简介",
})

const run = (store: Store, entries: SourceEntry[]) => {
  const unreadPage = vi.fn(async (sources: readonly Source[]) =>
    entries.filter((x) => sources.some((s) => s.key === x.sourceKey)),
  )
  const reader = async () => ({
    session: async () => ({ ownerId: owner, expiresAt: null }),
    unreadPage,
  })
  return { scanned: scanRecentHiddenReads({ store, reader, signal, now }), unreadPage }
}

const send = (store: Store) => {
  const markEntriesRead = vi.fn(async () => {})
  const synced = syncNewHiddenReads({
    ownerId: () => store.ownerId,
    allowed: () => true,
    outbox: store.hiddenRead,
    hidden: () => (item) => {
      const source = store.sources().find((s) => s.key === item.sourceKey)
      return item.reason === "subscription"
        ? source?.hideFromTimeline === true
        : !!item.observed &&
            isBlockedByRule(store, source, item.observed, publishedBlockRules(store))
    },
    reader: async () => ({
      session: async () => ({ ownerId: owner, expiresAt: null }),
      markEntriesRead,
    }),
    signal,
    now: () => now,
  })
  return { synced, markEntriesRead }
}

it("后台仅发送新入库的隐藏源与命中普通屏蔽的原文；旧库存及未知入库时间保持读态", async () => {
  const store = setup()
  const entries = [
    article(hidden, "101", "后台隐藏"),
    article(visible, "102", "应该屏蔽"),
    article(hidden, "103", "历史隐藏", started - 1),
    article(visible, "104", "历史屏蔽", started - 1),
    article(hidden, "105", "时间未知", null),
    article(visible, "106", "正常报道"),
    { ...article(hidden, "107", "已经读过"), read: true },
  ]
  expect(await run(store, entries).scanned).toEqual({ queued: 2 })
  expect(store.hiddenRead.pending(owner, now).map((p) => p.reason)).toEqual([
    "subscription",
    "block",
  ])
  const { synced, markEntriesRead } = send(store)
  expect(await synced).toEqual({ synced: 2 })
  expect(markEntriesRead).toHaveBeenCalledExactlyOnceWith(["101", "102"], false, signal)
  // 重启后重复拉到同一原文，也不会覆盖后来的人工读态。
  expect(await run(store, entries).scanned).toBeNull()
})

it("取消订阅隐藏后放弃已排队的同步，普通虚化不会排队", async () => {
  const store = setup("dim")
  expect(
    await run(store, [article(hidden, "201", "隐藏源"), article(visible, "202", "应该屏蔽")])
      .scanned,
  ).toEqual({ queued: 1 })
  store.replaceSources([{ ...hidden, hideFromTimeline: false }, visible])
  const { synced, markEntriesRead } = send(store)
  expect(await synced).toBeNull()
  expect(markEntriesRead).not.toHaveBeenCalled()
  expect(store.hiddenRead.pending(owner, now)).toHaveLength(0)
})

it("正文未知时不因否定条件标已读，启用内容条件才请求正文", async () => {
  const store = setup("block", true)
  const { scanned, unreadPage } = run(store, [article(visible, "301", "只有预览")])
  expect(await scanned).toBeNull()
  expect(unreadPage).toHaveBeenCalledWith(
    [hidden, visible],
    expect.objectContaining({ withContent: true }),
  )
  expect(store.hiddenRead.pending(owner, now)).toHaveLength(0)
})

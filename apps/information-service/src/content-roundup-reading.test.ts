import { randomUUID } from "node:crypto"

import { expect, it, vi } from "vitest"

import { automationApi } from "./automation-api"
import { generatedFeedQuerySchema } from "./generated-feeds"
import { existingHiddenReadIds, hiddenReadEligibility } from "./hidden-read-rules"
import { syncNewHiddenReads } from "./hidden-read-sync"
import { processingApi } from "./processing-api"
import { Store } from "./store"

it("汇总在时间线折叠成员并同步已读，独立卡片可阅读、收藏并随规则撤回", async () => {
  const store = new Store(":memory:")
  try {
    store.bindOwner("owner")
    store.replaceSources([
      { key: "feed/news", id: "news", title: "科技新闻", kind: "feed", view: 0, category: null },
    ])
    const rulePath = "/rules/roundup/activate"
    automationApi(store, "PUT", rulePath, {
      expectedRevision: store.automation.draft().revision,
      requestId: randomUUID(),
      rule: {
        id: "roundup",
        ownerId: "owner",
        name: "按主题汇总",
        enabled: true,
        order: 0,
        version: 1,
        when: { all: true },
        actions: [{ type: "group_entries", engine: "content", scope: { all: true } }],
        executionLocation: "processing_service",
      },
    })
    // 模拟背景标签已经完成。后续所有列表、详情、读态操作均经过正常读取接口。
    const add = (id: string, title: string, newFact?: string) => {
      const entry = {
        id,
        title,
        sourceKey: "feed/news",
        publishedAt: new Date(Date.now() - 60_000).toISOString(),
        description: "<p>这篇原文的简介</p>",
        content: `<p>长征十二号首飞取得成功。${newFact ?? title}。</p>`,
        url: null,
        read: false,
      }
      store.saveEntry(entry)
      store.contentTags.enqueue([entry])
      const [job] = store.contentTags.claim()
      expect(job).toBeDefined()
      store.contentTags.finish(
        job!,
        [{ id: null, name: "长征十二号首飞" }],
        {
          topic: "长征十二号首飞",
          section: null,
          ...(newFact
            ? { reading: { kind: "development" as const, quotes: [newFact], headline: null } }
            : {}),
          people: [],
          organizations: [],
          event: {
            subject: "长征十二号",
            action: "首飞取得成功",
            anchor: "长征十二号首飞取得成功",
            recurring: false,
            occurrence: null,
          },
        },
        { id: "cte_123456789012345678901234", name: "长征十二号首飞" },
        false,
        id === "2" ? { primary: "火箭运载能力", detail: null } : undefined,
      )
      return job!.fingerprint
    }
    const firstFingerprint = add("1", "发射时间")
    const query = generatedFeedQuerySchema.parse({ mode: "stories" })
    expect(store.reading.contentStoryPublications(query).items).toEqual([])
    add("2", "运载能力")
    const plan = vi.spyOn(store.contentStories, "plan")
    const legacyRevision = vi.spyOn(store.stories, "revision")
    const { items, coverage } = store.reading.contentStoryPublications(query)
    const firstVersion = store.reading.contentStoryPublicationUpdates(query, "").version
    const listing = vi.spyOn(store.reading, "contentStoryPublications")
    expect(store.reading.contentStoryPublicationUpdates(query, firstVersion)).toEqual({
      version: firstVersion,
      unchanged: true,
    })
    expect(listing).not.toHaveBeenCalled()
    expect(items).toHaveLength(1)
    const item = items[0]!
    expect(item).toMatchObject({
      id: expect.stringMatching(/^ctr_/u),
      materialCount: 2,
      read: false,
    })
    expect(coverage).toHaveLength(2)
    expect(coverage.map((row) => row.itemId).sort()).toEqual(["1", "2"])
    expect(store.contentStoryPublications.coverage()).toEqual([])
    // 列表只是读取。后台确认折叠才排队，模拟官方客户端以核对批次和重复发送。
    expect(store.hiddenRead.pending("owner", Date.now())).toEqual([])
    // 规则和标签也可能先于执行器启动，这些首次成组的成员仍然需要同步已读。
    expect(store.hiddenRead.isActive("owner")).toBe(false)
    expect(store.hiddenRead.activate("owner", () => existingHiddenReadIds(store))).toEqual({
      historicalExcluded: 0,
    })
    expect(store.hiddenRead.isActive("owner")).toBe(true)
    const signal = new AbortController().signal
    const markEntriesRead = vi.fn(async () => {})
    const sendReads = () =>
      syncNewHiddenReads({
        ownerId: () => store.ownerId,
        outbox: store.hiddenRead,
        allowed: () => store.schedule.activation().enabled,
        hidden: (items) => hiddenReadEligibility(store, items),
        reader: async () => ({
          session: async () => ({ ownerId: "owner", expiresAt: null }),
          markEntriesRead,
        }),
        signal,
      })
    store.contentRoundups.confirmMembers()
    expect(
      store.hiddenRead
        .pending("owner", Date.now())
        .map((row) => row.id)
        .sort(),
    ).toEqual(["1", "2"])
    expect(await sendReads()).toEqual({ synced: 2 })
    for (const id of ["1", "2"]) expect(store.entry("feed/news", id)?.read).toBe(true)
    expect(markEntriesRead).toHaveBeenCalledWith(expect.arrayContaining(["1", "2"]), false, signal)
    // 只有已成功返回的官方请求才同步原文索引，卡片继续保有自己的读态。
    expect(store.contentTags.originalReads.known("owner", "feed/news", "1")).toBe(true)
    expect(store.contentRoundups.publishedItems()[0]?.read).toBe(false)
    store.contentRoundups.confirmMembers()
    expect(await sendReads()).toBeNull()
    const page = store.reading.generatedPage(query)
    expect(processingApi(store, "POST", "/processing/generated-feed/items", query)).toMatchObject({
      items: [expect.objectContaining({ id: item.id })],
    })
    expect(
      processingApi(store, "POST", "/processing/generated-feed/locate", {
        query,
        storyId: item.id,
      }),
    ).toMatchObject({ target: { snapshotId: page.snapshotId } })
    const detailPath = `/processing/content-roundups/${item.id}`
    expect(processingApi(store, "GET", detailPath, {})).toMatchObject({
      title: "长征十二号首飞",
      sources: expect.arrayContaining(
        ["发射时间", "运载能力"].map((title) =>
          expect.objectContaining({
            title,
            sourceTitle: "科技新闻",
            description: "这篇原文的简介",
            labels:
              title === "发射时间"
                ? [{ id: expect.stringMatching(/^ct_/u), name: "长征十二号首飞" }]
                : [{ id: expect.stringMatching(/^ctv_/u), name: "火箭运载能力" }],
          }),
        ),
      ),
    })
    expect(legacyRevision).not.toHaveBeenCalled()
    expect(plan).not.toHaveBeenCalled()
    const readPath = `/processing/stories/${item.id}/reader-state`
    expect(
      processingApi(store, "POST", readPath, {
        revision: item.revision,
        read: true,
        collected: true,
      }),
    ).toMatchObject({ read: true, collected: true })
    expect(store.reading.generatedStats()).toMatchObject({ total: 1, unread: 0, collected: 1 })
    expect(store.reading.generatedPage({ ...query, mode: "collections" }).items[0]?.id).toBe(
      item.id,
    )

    // 标签复核只更新本篇的展示，已读汇总与该修订的收藏仍然有效。
    expect(
      store.contentTags.replaceReviewedLabels(
        { sourceKey: "feed/news", id: "1", expectedFingerprint: firstFingerprint },
        ["长征十二号首飞", "发射窗口"],
      ),
    ).toBe(true)
    const reviewed = store.contentRoundups.detail(item.id, item.revision)
    expect(
      reviewed?.sources.find((source) => source.id === "1")?.labels.map((tag) => tag.name),
    ).toEqual(["长征十二号首飞", "发射窗口"])
    expect(
      reviewed?.sources.find((source) => source.id === "2")?.labels.map((tag) => tag.name),
    ).toEqual(["火箭运载能力"])
    expect(store.contentRoundups.readerState(item.id)).toMatchObject({
      read: true,
      collected: true,
    })

    // 新材料重新打开汇总未读，旧游标及迟到回执不能继续代表当前成员。
    add("3", "首飞结果", "两颗试验卫星已完成在轨交付")
    const updated = store.reading.contentStoryPublications(query).items[0]!
    const changed = store.reading.contentStoryPublicationUpdates(query, firstVersion)
    expect(changed).toMatchObject({ items: [updated] })
    expect(updated).toMatchObject({ id: item.id, materialCount: 3, read: false, collected: true })
    expect(updated.revision).not.toBe(item.revision)
    expect(store.contentRoundups.detail(item.id)?.readerState).toMatchObject({
      read: false,
      collected: true,
      hasImportantUpdate: true,
    })
    const batch = (changes: object[]) =>
      processingApi(store, "POST", "/processing/stories/reader-states", {
        expectedOwnerId: "owner",
        changes,
      })
    expect(
      batch([
        { storyId: item.id, revision: item.revision, read: true },
        { storyId: "ctr_aa", read: true },
        { storyId: item.id, revision: updated.revision, collected: true },
      ]),
    ).toMatchObject({
      results: [
        { storyId: item.id, error: "write_failed" },
        { storyId: "ctr_aa", error: "write_failed" },
        { storyId: item.id, state: { read: false, collected: true } },
      ],
    })
    expect(() =>
      processingApi(store, "POST", readPath, { revision: item.revision, read: true }),
    ).toThrow()
    expect(store.reading.generatedPage({ ...query, snapshotId: page.snapshotId }).items).toEqual([])
    expect(store.reading.generatedPage({ ...query, refresh: true }).items[0]).toMatchObject({
      kind: "story",
      revision: updated.revision,
    })
    store.contentRoundups.confirmMembers()
    expect(store.hiddenRead.pending("owner", Date.now())).toMatchObject([
      { id: "3", reason: "roundup" },
    ])
    automationApi(store, "DELETE", rulePath, {
      expectedRevision: store.automation.draft().revision,
      requestId: randomUUID(),
    })
    expect(store.reading.contentStoryPublications(query)).toEqual({ items: [], coverage: [] })
    expect(store.reading.contentStoryPublicationUpdates(query, changed.version)).toMatchObject({
      items: [],
      coverage: [],
    })
    expect(() => processingApi(store, "GET", detailPath, {})).toThrow()
    expect(await sendReads()).toBeNull()
    expect(markEntriesRead).toHaveBeenCalledTimes(1)
    // 第三篇入队后规则已撤回，送出前须重核成员，保留它的未读状态。
    expect(store.entry("feed/news", "3")?.read).toBe(false)
  } finally {
    store.close()
  }
})

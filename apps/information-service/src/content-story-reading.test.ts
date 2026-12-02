import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryDigest } from "./content-stories"
import { contentStoryMaterials } from "./content-stories"
import { generatedFeedQuerySchema } from "./generated-feeds"
import { processingApi } from "./processing-api"
import { Store } from "./store"

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

// 只替代已成功模型结果，经过真实 Store、分页、私有读态和 API 接线验证。
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "folo-story-reading-"))
  const path = join(directory, "information.sqlite")
  const store = new Store(path)
  const db = new DatabaseSync(path)
  cleanups.push(() => {
    db.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  store.bindOwner("owner")
  store.replaceSources([
    { key: "feed/f1", id: "f1", kind: "feed", title: "来源", view: 0, category: "新闻" },
  ])
  const draft = store.automation.draft()
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          id: "stories",
          ownerId: "owner",
          name: "事件综述",
          enabled: true,
          order: 0,
          version: 1,
          executionLocation: "processing_service",
          when: { all: true },
          actions: [
            {
              type: "ai_aggregate",
              engine: "content",
              scope: { all: true },
              mode: "same_event",
              createPrompt: "综合事实",
              updatePrompt: "更新事实",
            },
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
      historySince: "2020-01-01T00:00:00Z",
      timeZone: "UTC",
      enabled: true,
    },
    0,
  )
  const digest: ContentStoryDigest = {
    id: "cts_123abc",
    title: "完整事件综述",
    status: "ready",
    revision: 1,
    updatedAt: "2026-11-17T12:00:00Z",
    imagesVerified: false,
    sentences: [{ id: "s1", text: "综合两篇原文的互补事实。", citations: [] }],
    sources: ["a", "b"].map((id) => ({
      id,
      sourceKey: "feed/f1",
      title: id,
      url: `https://example.com/${id}`,
      publishedAt: "2026-11-17T10:00:00Z",
    })),
  }
  db.prepare(
    `INSERT INTO content_stories(id,owner_id,label_id,title,status,signature,selection,source_count,revision,updated_at)
    VALUES(?,'owner','label',?,'pending','signature','[]',2,1,1)`,
  ).run(digest.id, digest.title)
  for (const source of digest.sources) {
    const payload = { ...source, read: false, description: null, content: "来源正文" }
    db.prepare(
      "INSERT INTO content_dedupe_items(owner_id,source_key,item_id,version,tag_fingerprint,labels,payload) VALUES('owner',?,?,'v1','fp','[]',?)",
    ).run(source.sourceKey, source.id, JSON.stringify(payload))
    db.prepare(
      "INSERT INTO content_tag_items VALUES('owner',?,?,'fp',? ,?,?,0,'ready','[]',0,NULL)",
    ).run(source.sourceKey, source.id, source.id, JSON.stringify(payload), source.publishedAt)
  }
  db.prepare("INSERT INTO content_story_revisions VALUES('owner',?,1,'[]',?)").run(
    digest.id,
    JSON.stringify(digest),
  )
  return { store, digest, db }
}

function publishDigest(db: DatabaseSync, digest: ContentStoryDigest) {
  // 只写入已发布综述的夹具，分页和覆盖继续通过真实读侧投影。
  db.prepare(
    "INSERT INTO content_stories(id,owner_id,label_id,title,status,signature,selection,source_count,revision,updated_at) VALUES(?,'owner',?,?,'ready','sig','[]',2,1,1)",
  ).run(digest.id, digest.id, digest.title)
  const signatures = digest.sources.flatMap((source) => {
    const payload = { ...source, read: false, description: null, content: "新来源正文" }
    const encoded = JSON.stringify(payload)
    db.prepare(
      "INSERT INTO content_tag_items VALUES('owner',?,?,'fp',? ,?,?,0,'ready','[]',0,NULL)",
    ).run(source.sourceKey, source.id, source.id, encoded, source.publishedAt)
    const { lastInsertRowid } = db
      .prepare(
        "INSERT INTO content_dedupe_items(owner_id,source_key,item_id,version,tag_fingerprint,labels,payload,material,material_status) VALUES('owner',?,?,'v1','fp','[]',?,?,'ready')",
      )
      .run(source.sourceKey, source.id, encoded, encoded)
    return contentStoryMaterials([
      {
        seq: Number(lastInsertRowid),
        owner: "owner",
        version: "v1",
        entry: payload,
        material: payload,
        materialStatus: "ready",
      },
    ]).map((material) => material.signature)
  })
  db.prepare("INSERT INTO content_story_revisions VALUES('owner',?,1,?,?)").run(
    digest.id,
    JSON.stringify(signatures),
    JSON.stringify(digest),
  )
}

describe("新综述普通文章接线", () => {
  it("进入事件综述分页、统计和定位，按来源分类筛选", () => {
    const { store, digest } = fixture()
    const query = generatedFeedQuerySchema.parse({ mode: "stories" })
    const page = store.reading.generatedPage(query)
    expect(page.items).toEqual([
      expect.objectContaining({ id: digest.id, kind: "story", materialCount: 2 }),
    ])
    expect(store.reading.generatedStats()).toMatchObject({ total: 1, unread: 1 })
    expect(
      processingApi(store, "POST", "/processing/generated-feed/locate", {
        storyId: digest.id,
        query,
      }),
    ).toMatchObject({ target: { snapshotId: expect.any(String) } })
    expect(
      store.reading.contentStoryPublications({ ...query, sourceKeys: ["feed/else"] }).items,
    ).toEqual([])
    expect(
      store.reading.contentStoryPublications({ ...query, category: { view: 0, name: "新闻" } })
        .items,
    ).toHaveLength(1)
    expect(store.reading.contentStoryPublications({ ...query, view: 1 }).items).toEqual([])
    expect(
      processingApi(store, "GET", "/processing/content-stories/cts_123abc", { revision: 1 }),
    ).toEqual(digest)
  })

  it("当前规则排除来源后，旧冻结游标也退出该条目，历史正文仍可直链阅读", () => {
    const { store, digest } = fixture()
    const query = generatedFeedQuerySchema.parse({ mode: "stories" })
    const page = store.reading.generatedPage(query)
    expect(page.items).toHaveLength(1)
    store.replaceSources([
      { key: "feed/f1", id: "f1", kind: "feed", title: "来源", view: 0, category: "范围之外" },
    ])
    const current = store.automation.draft()
    const saved = store.automation.saveDraft(
      {
        ...current.config,
        rules: current.config.rules.map((rule) => ({
          ...rule,
          when: {
            anyOf: [
              {
                allOf: [
                  { field: "category_ref", operator: "eq", value: { view: 0, name: "新闻" } },
                ],
              },
            ],
          },
        })),
      },
      current.revision,
    )
    // 正式发布校验引用分类，夹具保留一个合法分类来源；被覆盖的原来源已经移出该分类。
    store.replaceSources([
      { key: "feed/f1", id: "f1", kind: "feed", title: "来源", view: 0, category: "范围之外" },
      { key: "feed/other", id: "other", kind: "feed", title: "参考", view: 0, category: "新闻" },
    ])
    store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
    expect(store.reading.generatedPage({ ...query, snapshotId: page.snapshotId }).items).toEqual([])
    expect(store.contentStoryPublications.digest(digest.id)?.title).toBe(digest.title)
  })

  it("新旧库存按时间排序建立快照，发布修订只刷新新投影", () => {
    const { store, digest, db } = fixture()
    const query = generatedFeedQuerySchema.parse({ mode: "stories" })
    const first = store.reading.generatedPage(query)
    const legacyReads = vi.spyOn(store.processingState, "publishedPointers")
    const newer = {
      ...digest,
      id: "cts_456def",
      title: "较新综述",
      updatedAt: "2026-11-17T13:00:00Z",
      sources: digest.sources.map((source) => ({ ...source, id: `other-${source.id}` })),
    }
    publishDigest(db, newer)
    const refreshed = store.reading.generatedPage({ ...query, refresh: true })
    expect(refreshed.items.map((item) => item.id)).toEqual([newer.id, digest.id])
    expect(
      store.reading
        .generatedPage({ ...query, snapshotId: first.snapshotId })
        .items.map((item) => item.id),
    ).toEqual([digest.id])
    expect(legacyReads).not.toHaveBeenCalled()
  })

  it("正序从范围内最早未读综述分页，刷新不改变旧游标和覆盖关系", () => {
    const { store, digest, db } = fixture()
    store.replaceSources([
      { key: "feed/f1", id: "f1", kind: "feed", title: "来源", view: 0, category: "新闻" },
      { key: "feed/f2", id: "f2", kind: "feed", title: "其他", view: 0, category: "新闻" },
    ])
    const publishAt = (id: string, hour: string, sourceKey = "feed/f1") =>
      publishDigest(db, {
        ...digest,
        id,
        title: id,
        updatedAt: `2026-11-17T${hour}:00:00Z`,
        sources: digest.sources.map((source) => ({
          ...source,
          id: `${id}-${source.id}`,
          sourceKey,
        })),
      })
    // 同时间先插入 ID 靠后的综述，确保翻页顺序实际来自稳定的次序键。
    publishAt("cts_ab12", "10")
    publishAt("cts_ab11", "10")
    publishAt("cts_ab09", "09")
    publishAt("cts_ab08", "08", "feed/f2")
    processingApi(store, "POST", "/processing/stories/cts_ab09/reader-state", {
      read: true,
      revision: 1,
    })
    const query = generatedFeedQuerySchema.parse({
      mode: "stories",
      sourceKeys: ["feed/f1"],
      unreadOnly: true,
      sortOrder: "asc",
      limit: 1,
    })
    const first = store.reading.generatedPage(query)
    expect(first).toMatchObject({ items: [{ id: "cts_ab11" }], total: 3 })
    expect(first.nextCursor).toEqual(expect.any(String))
    const second = store.reading.generatedPage({ ...query, cursor: first.nextCursor! })
    expect(second).toMatchObject({ snapshotId: first.snapshotId, items: [{ id: "cts_ab12" }] })
    expect(store.reading.generatedPage({ ...query, cursor: second.nextCursor! })).toMatchObject({
      items: [{ id: digest.id }],
      nextCursor: null,
    })
    const withoutSort = store.reading.generatedPage({ ...query, sortOrder: undefined })
    expect(withoutSort).toMatchObject({ items: [{ id: digest.id }] })
    expect(withoutSort.snapshotId).not.toBe(first.snapshotId)
    expect(() =>
      store.reading.generatedPage({ ...query, cursor: withoutSort.nextCursor! }),
    ).toThrow("invalid_pagination")
    publishAt("cts_ab07", "07")
    const refreshed = store.reading.generatedPage({ ...query, refresh: true })
    expect(refreshed).toMatchObject({ items: [{ id: "cts_ab07" }], total: 4 })
    expect(refreshed.snapshotId).not.toBe(first.snapshotId)
    expect(store.reading.generatedPage({ ...query, cursor: first.nextCursor! })).toMatchObject({
      items: [{ id: "cts_ab12" }],
      latestAvailable: true,
    })
    // 未读综述已读后不显示，其原文仍应隐藏，且其他来源不会混入覆盖范围。
    const { coverage } = store.reading.contentStoryPublications(query)
    expect(coverage).toContainEqual(
      expect.objectContaining({ storyId: "cts_ab09", sourceKey: "feed/f1" }),
    )
    expect(coverage.every((item) => item.sourceKey === "feed/f1")).toBe(true)
  })

  it("读态收藏独立更新，冻结分页读态即时失效，原文和标签状态不受影响", () => {
    const { store, digest, db } = fixture()
    const query = generatedFeedQuerySchema.parse({ mode: "stories" })
    const first = store.reading.generatedPage(query)
    const before = db.prepare("SELECT COUNT(*) AS count FROM entries").get()
    const legacyReads = vi.spyOn(store.processingState, "publishedPointers")
    expect(
      processingApi(store, "POST", `/processing/stories/${digest.id}/reader-state`, {
        read: true,
        collected: true,
        revision: 1,
      }),
    ).toMatchObject({ read: true, collected: true, link: null })
    expect(
      store.reading.generatedPage({ ...query, snapshotId: first.snapshotId }).items[0],
    ).toMatchObject({ read: true, collected: true })
    expect(legacyReads).not.toHaveBeenCalled()
    expect(store.reading.generatedStats()).toMatchObject({ total: 1, unread: 0, collected: 1 })
    expect(store.reading.generatedPage({ ...query, mode: "collections" }).items).toHaveLength(1)
    expect(db.prepare("SELECT COUNT(*) AS count FROM entries").get()).toEqual(before)
    expect(() => store.bindOwner("other")).toThrow("account_changed")
  })
})

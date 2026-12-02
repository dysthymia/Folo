import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentDedupeItem } from "./content-dedupe"
import { ContentDedupeStore } from "./content-dedupe"
import type { ContentStoryDigest } from "./content-stories"
import { contentStoryMaterials, ContentStoryStore } from "./content-stories"
import { ContentStoryPublicationStore } from "./content-story-publications"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"

const connections: DatabaseSync[] = []
const now = Date.parse("2026-11-17T06:00:00Z")
afterEach(() => {
  vi.restoreAllMocks()
  for (const db of connections.splice(0)) db.close()
})

// 通过真实标签、去重和正文入口准备材料；发布夹具只替代已经成功的模型输出。
function setup() {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner: string | null = "owner"
  const tags = new ContentTagStore(db, () => owner)
  const dedupe = new ContentDedupeStore(db, () => owner)
  new ContentStoryStore(db, () => owner)
  const store = new ContentStoryPublicationStore(db, () => owner)
  for (const id of ["a", "b", "c", "d"]) {
    const entry: ContentTagEntry = {
      id,
      sourceKey: "feed/news",
      title: `材料${id}`,
      url: `https://example.com/${id}`,
      publishedAt: new Date(now - 1000).toISOString(),
      read: false,
      description: "",
    }
    tags.enqueue([entry], now)
    tags.finish(tags.claim(now)[0]!, [{ id: null, name: "同一具体事件" }])
  }
  dedupe.plan(now)
  const items = new Map<string, ContentDedupeItem>()
  for (const row of db.prepare("SELECT * FROM content_dedupe_items").all()) {
    const entry = JSON.parse(String(row.payload)) as ContentTagEntry
    const material = {
      ...entry,
      content: `这是${entry.id}提供的完整正文，说明可核对的具体事件事实。`,
    }
    const item: ContentDedupeItem = {
      seq: Number(row.seq),
      owner: "owner",
      version: String(row.version),
      entry,
      material: null,
      materialStatus: String(row.material_status),
    }
    dedupe.saveMaterial(item, material)
    items.set(entry.id, { ...item, material, materialStatus: "ready" })
  }
  const publish = (id: string, ids: string[], revision = 1, offset = 0) => {
    const materials = contentStoryMaterials(ids.map((source) => items.get(source)!))
    const digest: ContentStoryDigest = {
      id,
      revision,
      title: `综述${id}`,
      updatedAt: new Date(now + revision * 1000 + offset).toISOString(),
      status: "ready",
      imagesVerified: false,
      sources: materials.map(({ item: { entry } }) => ({
        id: entry.id,
        sourceKey: entry.sourceKey,
        title: entry.title,
        url: entry.url,
        publishedAt: entry.publishedAt,
      })),
      sentences: materials.map(({ item, text }) => ({
        id: `${revision}-${item.entry.id}`,
        text: `${item.entry.id}提供的事件事实。`,
        citations: [
          { itemId: item.entry.id, title: item.entry.title, url: item.entry.url, quote: text },
        ],
      })),
    }
    db.prepare(
      `INSERT INTO content_stories(id,owner_id,label_id,title,status,signature,selection,source_count,revision,updated_at)
        VALUES(?,'owner',?,?,'ready','signature','[]',?,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,title=excluded.title`,
    ).run(id, id, digest.title, ids.length, revision, now)
    db.prepare("INSERT INTO content_story_revisions VALUES('owner',?,?,?,?)").run(
      id,
      revision,
      JSON.stringify(materials.map((material) => material.signature)),
      JSON.stringify(digest),
    )
    return digest
  }
  return { db, store, publish, items, setOwner: (value: string | null) => (owner = value) }
}

describe("独立综述发布投影", () => {
  it("作为普通生成源条目发布，更新 pending/failed 保留已成功修订与覆盖", () => {
    const { db, store, publish } = setup()
    expect(store.publishedItems()).toEqual([])
    publish("cts_main", ["a", "b"])
    expect(store.publishedItems()[0]).toMatchObject({
      id: "cts_main",
      storyId: "cts_main",
      revision: 1,
      kind: "story",
      origin: "generated",
      generatedFeedId: "generated:events",
      materialCount: 2,
      read: false,
      collected: false,
      summary: "a提供的事件事实。\n\nb提供的事件事实。",
    })
    for (const status of ["pending", "failed"]) {
      db.prepare("UPDATE content_stories SET status=? WHERE id='cts_main'").run(status)
      expect(store.digest("cts_main")?.revision).toBe(1)
      expect(store.coverage().map((source) => source.itemId)).toEqual(["a", "b"])
    }
    // 同标签但尚未纳入成功修订的新文章不会被隐藏。
    expect(store.coverage().some((source) => source.itemId === "c")).toBe(false)
  })

  it("覆盖逐篇核对完整正文签名，正文变更、缺失或上游版本待同步时立即保留原文", () => {
    const { db, store, publish } = setup()
    publish("cts_main", ["a", "b"])
    expect(store.coverage()).toHaveLength(2)
    db.prepare(
      "UPDATE content_dedupe_items SET material=json_set(material,'$.content','已经变化的新正文事实。') WHERE item_id='a'",
    ).run()
    expect(store.coverage().map((source) => source.itemId)).toEqual(["b"])
    db.prepare(
      "UPDATE content_tag_items SET payload=json_set(payload,'$.materialVersion','new') WHERE item_id='b'",
    ).run()
    expect(store.coverage()).toEqual([])
    db.prepare("UPDATE content_dedupe_items SET material=NULL WHERE item_id='b'").run()
    expect(store.coverage()).toEqual([])
  })

  it("人工恢复优先于所有综述和现有去重隐藏，拒绝错误修订及不属于综述的来源", () => {
    const { db, store, publish } = setup()
    publish("cts_one", ["a", "b"])
    publish("cts_two", ["a", "c"])
    expect(store.restoreSource("cts_one", "a", 2)).toBe(false)
    expect(store.restoreSource("cts_one", "d", 1)).toBe(false)
    expect(store.restoreSource("cts_one", "a", 1)).toBe(true)
    expect(
      store
        .coverage()
        .map((source) => source.itemId)
        .sort(),
    ).toEqual(["b", "c"])
    db.prepare("UPDATE content_dedupe_items SET restored=1 WHERE item_id='b'").run()
    expect(store.coverage().map((source) => source.itemId)).toEqual(["c"])
    expect(store.publishedItems()).toHaveLength(2)
  })

  it("较大来源集合吸收被完全包含的综述，相同集合保留更新版本并稳定排序", () => {
    const { store, publish } = setup()
    publish("cts_old", ["a", "b", "c"], 1, -500)
    publish("cts_small", ["a", "b"])
    publish("cts_new", ["a", "b", "c"])
    publish("cts_other", ["c", "d"])
    expect(store.publishedItems().map((item) => item.id)).toEqual(["cts_new", "cts_other"])
    expect(new Set(store.coverage().map((source) => source.storyId))).toEqual(
      new Set(["cts_new", "cts_other"]),
    )
    expect(store.digest("cts_small")?.sources).toHaveLength(2)
  })

  it("收藏和已读只写综述自己的状态，旧修订冻结阅读不会误读新修订", () => {
    const { db, store, publish } = setup()
    const original = publish("cts_main", ["a", "b"])
    expect(store.readerState("cts_main", { read: true, collected: true })).toMatchObject({
      read: true,
      collected: true,
      readRevision: 1,
    })
    publish("cts_main", ["a", "b", "c"], 2)
    expect(store.digest("cts_main", 1)).toEqual(original)
    expect(store.readerState("cts_main", { read: true, revision: 1 })).toMatchObject({
      read: false,
      collected: true,
      hasImportantUpdate: true,
    })
    expect(store.readerState("cts_main", { revision: 999, read: true })).toBeNull()
    expect(store.publishedItems()[0]?.read).toBe(false)
    expect(store.readerState("cts_main", { revision: 2, read: true })?.read).toBe(true)
    expect(store.readerState("cts_main", { read: false, collected: false })).toMatchObject({
      read: false,
      collected: false,
      collectedAt: null,
    })
    expect(db.prepare("SELECT DISTINCT read_state FROM content_tag_items").all()).toEqual([
      { read_state: 0 },
    ])
  })

  it("缓存重复投影不重读正文，账号切换隔离正文、读态、恢复和覆盖", () => {
    const { db, store, publish, setOwner } = setup()
    publish("cts_main", ["a", "b"])
    store.coverage()
    const prepare = vi.spyOn(db, "prepare")
    expect(store.coverage()).toHaveLength(2)
    store.publishedItems()
    expect(prepare.mock.calls.some(([sql]) => sql.includes("SELECT i.*"))).toBe(false)
    store.readerState("cts_main", { read: true })
    expect(store.coverage()).toHaveLength(2)
    expect(prepare.mock.calls.some(([sql]) => sql.includes("SELECT i.*"))).toBe(false)
    setOwner("other")
    expect(store.digest("cts_main")).toBeNull()
    expect(store.readerState("cts_main", { collected: true })).toBeNull()
    expect(store.restoreSource("cts_main", "a")).toBe(false)
    expect(store.coverage()).toEqual([])
    expect(store.publishedItems()).toEqual([])
    setOwner(null)
    expect(store.publishedItems()).toEqual([])
    setOwner("owner")
    expect(store.publishedItems()[0]?.read).toBe(true)
  })
})

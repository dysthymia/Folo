import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import type { ConditionSet } from "@follow/information-core"
import { join } from "pathe"
import { expect, it } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ContentDedupeRole } from "./content-dedupe"
import { runContentDedupeWorker } from "./content-dedupe-worker"
import type { ContentTagEntry } from "./content-tags"
import { hiddenReadEligibility } from "./hidden-read-rules"
import { processingApi } from "./processing-api"
import { Store } from "./store"

const indexedAt = Date.parse("2026-12-05T07:00:00Z")
const longAfter = indexedAt + 72 * 60 * 60_000
const internet: ConditionSet = {
  anyOf: [
    { allOf: [{ field: "category_ref", operator: "eq", value: { view: 0, name: "互联网" } }] },
  ],
}
const independent: ConditionSet = {
  anyOf: [{ allOf: [{ field: "category_ref", operator: "eq", value: { view: 0, name: "AI" } }] }],
}
const first: ContentTagEntry = {
  id: "1408086075028496386",
  sourceKey: "feed/first",
  title: "Gemini 4 Neon 8 步搭建 AI Agent 战队完全实战手册",
  url: "https://x.com/shadouyoua/status/2129103604921606176",
  publishedAt: "2026-12-05T06:40:30.256Z",
  description: null,
  read: true,
}
const second: ContentTagEntry = {
  ...first,
  id: "1408795123126308873",
  sourceKey: "feed/second",
  title: "Gemini 4 Neon 8步搭建AI Agent战队完全实战手册",
  publishedAt: "2026-12-05T06:40:30.426Z",
}

function fixture(path = ":memory:") {
  const store = new Store(path)
  store.bindOwner("owner")
  store.replaceSources(
    ["first", "second", "outside", "ai"].map((id) => ({
      key: `feed/${id}`,
      kind: "feed" as const,
      id,
      title: `来源 ${id}`,
      category: id === "outside" ? "未授权" : id === "ai" ? "AI" : "互联网",
      view: 0,
    })),
  )
  const draft = store.automation.draft()
  const common = {
    ownerId: "owner",
    enabled: true,
    order: 0,
    version: 1,
    executionLocation: "processing_service" as const,
  }
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          ...common,
          id: "dedupe",
          name: "语义去重",
          when: independent,
          actions: [{ type: "ai_dedupe", engine: "content", scope: independent }],
        },
        {
          ...common,
          id: "roundup",
          name: "事件汇总",
          order: 1,
          when: internet,
          actions: [{ type: "group_entries", engine: "content", scope: internet }],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  store.schedule.save(
    {
      sourceKeys: [],
      scope: { mode: "rules" },
      historySince: "2020-01-01T00:00:00Z",
      timeZone: "UTC",
      enabled: true,
    },
    0,
  )
  return store
}

function roles(store: Store) {
  return (
    processingApi(store, "GET", "/processing/content-dedupe/roles", {}) as {
      roles: ContentDedupeRole[]
    }
  ).roles
}

it("同一原帖在互联网汇总范围内直接折叠，历史已读和两条来源仍可查到", async () => {
  const directory = mkdtempSync(join(tmpdir(), "folo-exact-original-"))
  const path = join(directory, "fixture.sqlite")
  let store = fixture(path)
  try {
    store.contentTags.enqueue([first, second], indexedAt)
    for (const job of store.contentTags.claim(indexedAt))
      store.contentTags.finish(job, [{ id: null, name: "Gemini Agent 手册" }])
    store.contentDedupe.plan(longAfter)
    await store.close()
    // 模拟从已存在标签和去重条目的数据库升级，仅回填本地折叠索引。
    const db = new DatabaseSync(path)
    try {
      expect(
        db.prepare("SELECT count(*) AS n FROM content_tag_items WHERE status='ready'").get()?.n,
      ).toBe(2)
      db.exec(
        "DELETE FROM content_dedupe_x_members; DELETE FROM content_dedupe_meta WHERE key='exact-x-v1'",
      )
      expect(db.prepare("SELECT count(*) AS n FROM content_dedupe_queue").get()?.n).toBe(0)
    } finally {
      db.close()
    }
    store = new Store(path)
    expect(store.contentAutomation.allowsPair("dedupe", first, second)).toBe(false)
    expect(store.contentDedupe.claim(longAfter)).toEqual([])
    const keeper = roles(store).find(({ kind }) => kind === "keeper")!
    const hidden = roles(store).find(({ kind }) => kind === "merged")!
    expect(keeper.itemId).toBe(first.id)
    expect(hidden).toMatchObject({ itemId: second.id, sameOriginal: true })
    // 逐篇查到的是和阅读列表相同的本地折叠，首次查阅与恢复都不凭空补写模型回执。
    const exactRecords = async (entry: ContentTagEntry) =>
      (
        await store.articleRecords.search("owner", { id: entry.id, sourceKey: entry.sourceKey })
      ).records.filter((record) => record.stage === "exact_dedupe")
    for (const [entry, role] of [
      [first, "keeper"],
      [second, "merged"],
    ] as const) {
      expect(await exactRecords(entry)).toMatchObject([
        {
          rule: "same-x-original",
          timestamp: null,
          parsed: {
            role,
            representative: { id: first.id, sourceKey: first.sourceKey },
            foldedSources: [{ id: second.id, sourceKey: second.sourceKey }],
          },
        },
      ])
    }
    const group = store.contentDedupe.group(keeper.inputSeq, { offset: 0, limit: 5 })
    expect(group.representative.sourceTitle).toBe("来源 first")
    expect(group.members).toMatchObject([
      { itemId: second.id, sourceTitle: "来源 second", canRestore: true },
    ])
    expect(store.hiddenRead.pending("owner", longAfter)).toEqual([])
    expect(
      hiddenReadEligibility(store, [
        { sourceKey: second.sourceKey, id: second.id, inbox: false, reason: "dedupe", attempts: 0 },
      ])({
        sourceKey: second.sourceKey,
        id: second.id,
        inbox: false,
        reason: "dedupe",
        attempts: 0,
      }),
    ).toBe(false)
    store.contentDedupe.restore(hidden.inputSeq, group.fingerprint)
    expect(roles(store)).toMatchObject([{ itemId: second.id, kind: "restored" }])
    expect(await exactRecords(first)).toEqual([])
    expect(await exactRecords(second)).toEqual([])
    const verify = new DatabaseSync(path, { readOnly: true })
    try {
      expect(verify.prepare("SELECT DISTINCT read_state FROM content_tag_items").all()).toEqual([
        { read_state: 1 },
      ])
      for (const table of [
        "content_dedupe_queue",
        "content_dedupe_pairs",
        "content_dedupe_runs",
        "hidden_read_outbox",
      ])
        expect(verify.prepare(`SELECT count(*) n FROM ${table}`).get()?.n).toBe(0)
    } finally {
      verify.close()
    }
  } finally {
    await store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("优先保留未读，拒绝同标题不同帖、站外链接、未知读态及范围外来源", () => {
  const store = fixture()
  try {
    const unread = {
      ...second,
      url: "https://mobile.twitter.com/status/status/2129103604921606176/photo/1?lang=en",
      read: false,
    }
    store.contentTags.enqueue(
      [
        first,
        unread,
        { ...unread, id: "other-post", url: first.url!.replace(/\d+$/u, "5555") },
        { ...unread, id: "spoof", url: first.url!.replace("x.com", "example.test/x.com") },
        { ...first, id: "outside", sourceKey: "feed/outside" },
        { ...first, id: "unknown", read: null },
      ],
      indexedAt,
    )
    store.contentDedupe.plan(indexedAt)
    expect(
      roles(store)
        .filter(({ kind }) => kind === "merged")
        .map(({ itemId }) => itemId),
    ).toEqual([first.id])
    expect(roles(store).find(({ kind }) => kind === "keeper")).toMatchObject({ itemId: unread.id })
    // 读态互换后立即重选代表，无须等待下一轮去重，也没有新增同步回执。
    store.contentTags.enqueue(
      [
        { ...first, read: false },
        { ...unread, read: true },
      ],
      indexedAt,
    )
    expect(roles(store).find(({ kind }) => kind === "keeper")).toMatchObject({ itemId: first.id })
    expect(store.hiddenRead.pending("owner", longAfter)).toEqual([])
    const schedule = store.schedule.snapshot()
    store.schedule.save({ ...schedule.config!, enabled: false }, schedule.revision)
    expect(roles(store)).toEqual([])
  } finally {
    store.close()
  }
})

it("未打标签的短标题镜像也能在后台折叠，无须取正文或调用模型", async () => {
  const store = fixture()
  try {
    store.contentTags.enqueue(
      [
        { ...first, title: "帖", read: false },
        { ...second, title: "转载", read: false },
      ],
      indexedAt,
    )
    await expect(
      runContentDedupeWorker({
        store,
        aiConfig: new AIConfigStore("/unused-folo-exact-x.json"),
        runtimeDir: "/unused-folo-runtime",
        signal: new AbortController().signal,
        reader: async () => {
          throw new Error("unexpected_body_request")
        },
        evaluate: async () => {
          throw new Error("unexpected_model_request")
        },
      }),
    ).resolves.toBeNull()
    expect(roles(store).find(({ kind }) => kind === "merged")).toMatchObject({
      itemId: second.id,
      sameOriginal: true,
    })
  } finally {
    store.close()
  }
})

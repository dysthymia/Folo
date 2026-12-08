import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { afterEach, describe, expect, it, vi } from "vitest"

import { Store } from "./store"

const stores: Store[] = []
const directories: string[] = []
const fixtures = () => {
  const directory = mkdtempSync(join(tmpdir(), "folo-record-view-"))
  directories.push(directory)
  const path = join(directory, "information.sqlite")
  const store = new Store(path)
  stores.push(store)
  store.bindOwner("owner")
  return { store, path }
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()))
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const original = (id: string, sourceKey: string, url: string) => ({
  id,
  sourceKey,
  url,
  title: `来源 ${sourceKey} 的原文`,
  publishedAt: "2026-12-07T03:36:06Z",
  read: false,
  description: "原文简介",
  content: "已采集原文",
})

describe("文章记录只读检索", () => {
  it("同链接跨 X 和 Twitter 的不同条目先分开选择，按来源查 ID 才取出自己的重试", async () => {
    const { store } = fixtures()
    store.replaceSources([
      { key: "feed/a", id: "a", kind: "feed", title: "第一来源", category: null, view: 0 },
    ])
    const url = "https://x.com/shadouyoua/status/2129103604921606176"
    const a = original("1408086075028496386", "feed/a", `${url}?utm_source=one`)
    const b = original("1408795123126308873", "feed/b", url)
    store.saveEntry(a)
    store.saveEntry(b)
    // 历史中的签名链接即使指向同一个 status，也不能被普通链接召回或泄漏参数。
    store.saveEntry(original("signed", "feed/c", `${url}?utm_token=fixture`))

    const refs = [{ ...a, materialFingerprint: "v1" }]
    store.articleJournal.record("owner", {
      stage: "tags",
      status: "failed",
      refs,
      version: "1",
      reason: "无效返回",
      callId: "try1",
      rawResponse: "invalid result",
    })
    store.articleJournal.record("owner", {
      stage: "calibration",
      status: "completed",
      refs,
      version: "2",
      callId: "try2",
      parsed: { labels: ["Gemini"] },
      rawResponse: '{"label":"Gemini"}',
    })
    const choices = await store.articleRecords.search("owner", {
      url: "https://twitter.com/other/status/2129103604921606176#fragment",
    })
    expect(choices.entries.map((x) => x.id)).toEqual([a.id, b.id])
    expect(choices.entries[0]?.sourceTitle).toBe("第一来源")
    expect(choices.selected).toBeNull()
    expect(choices.records).toEqual([])
    const selected = await store.articleRecords.search("owner", {
      id: a.id,
      sourceKey: a.sourceKey,
    })
    expect(selected.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "tags",
          status: "failed",
          callId: "try1",
          rawResponse: "invalid result",
        }),
        expect.objectContaining({
          stage: "calibration",
          callId: "try2",
          version: "2",
          materialFingerprint: "v1",
          rawResponseState: "stored",
        }),
      ]),
    )
    const other = await store.articleRecords.search("owner", { id: b.id })
    expect(other.records.some((r) => r.origin === "recorded")).toBe(false)
    expect((await store.articleRecords.search("someone-else", { id: a.id })).entries).toEqual([])
    expect(store.entry(a.sourceKey, a.id)?.read).toBe(false)
  })

  it("历史来源和 URL 的业务参数精确匹配，日志故障仅影响详细回执", async () => {
    const { store } = fixtures()
    const a = original("article", "feed/a", "https://example.org/report?lang=en&v=2&utm_source=x")
    const b = original("article", "feed/b", "https://example.org/report?v=1&lang=en")
    store.saveEntry(a)
    store.saveEntry(b)
    const aOnly = await store.articleRecords.search("owner", {
      url: "https://example.org/report?v=2&lang=en#section",
    })
    expect(aOnly.selected).toMatchObject({ id: "article", sourceKey: "feed/a" })
    expect((await store.articleRecords.search("owner", { id: "article" })).selected).toBeNull()
    vi.spyOn(store.articleJournal, "find").mockRejectedValue(new Error("private disk error"))
    vi.spyOn(store.articleJournal, "read").mockRejectedValue(new Error("private disk error"))
    const result = await store.articleRecords.search("owner", {
      id: "article",
      sourceKey: "feed/a",
    })
    expect(result.journalUnavailable).toBe(true)
    expect(result.records).toContainEqual(
      expect.objectContaining({
        stage: "filter",
        origin: "historical",
        rawResponseState: "missing",
      }),
    )
    expect(JSON.stringify(result)).not.toContain("private disk error")
  })

  it("按当前指纹显示 Aztec 两篇的不同事件状态，同一条保留双方决定可从任一来源查询", async () => {
    const { store, path } = fixtures()
    const topic = "Aztec Labs开源Oxide安全协议"
    const a = original(
      "1410466607225921539",
      "feed/a",
      "https://www.techflowpost.com/newsletter/148643/aztec-labs-opensource-oxide-zk-money-protected",
    )
    const b = original(
      "1410524188208312341",
      "feed/b",
      "https://www.chaincatcher.com/article/2310860",
    )
    const db = new DatabaseSync(path)
    try {
      for (const [index, e] of [a, b].entries()) {
        store.saveEntry(e)
        db.prepare(
          "INSERT INTO content_tag_items(owner_id,source_key,item_id,fingerprint,identity_key,payload,published_at,read_state,status,labels,updated_at) VALUES('owner',?,?,'tag',?,?,?,0,'ready',?,1)",
        ).run(
          e.sourceKey,
          e.id,
          e.url,
          JSON.stringify({ ...e, roundupMaterial: { version: "body" } }),
          e.publishedAt,
          JSON.stringify([{ id: "narrow", name: topic }]),
        )
        db.prepare(
          "INSERT INTO content_tag_roundup_profiles(owner_id,identity_key,fingerprint,topic_id,entity_labels,event_state,event_material_version) VALUES('owner',?,'tag',?,'[]',?,'body')",
        ).run(e.url, index ? null : "event-oxide", index ? "pending" : "event")
        db.prepare(
          "INSERT INTO content_dedupe_items(seq,owner_id,source_key,item_id,version,tag_fingerprint,labels,payload) VALUES(?,'owner',?,?,'v','tag','[]',?)",
        ).run(index + 1, e.sourceKey, e.id, JSON.stringify(e))
      }
      // 这里只有旧关系和已保存的理由，不凭解析结果拼出当时的模型回答。
      db.prepare(
        "INSERT INTO content_dedupe_pairs(pair_key,owner_id,left_seq,right_seq,left_version,right_version,status,updated_at,duplicate,reason) VALUES('pair','owner',1,2,'v','v','decided',2,0,?)",
      ).run("两篇各有新增事实")
    } finally {
      db.close()
    }
    for (const [index, e] of [a, b].entries()) {
      const rows = (await store.articleRecords.search("owner", { id: e.id })).records
      expect(rows).toContainEqual(
        expect.objectContaining({
          stage: "event",
          status: index ? "pending" : "completed",
          timestamp: null,
          rawResponseState: "missing",
        }),
      )
      expect(rows).toContainEqual(
        expect.objectContaining({
          stage: "dedupe",
          action: "比较结果保留两篇原文",
          parsed: expect.objectContaining({ duplicate: false, otherId: index ? a.id : b.id }),
        }),
      )
      expect(rows.every((r) => !r.rawResponse)).toBe(true)
      expect(store.entry(e.sourceKey, e.id)?.read).toBe(false)
    }
  })
})

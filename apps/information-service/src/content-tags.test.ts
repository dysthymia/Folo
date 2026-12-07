import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ContentTagEntry } from "./content-tags"
import { CONTENT_TAG_VERSION, contentTagEligible, ContentTagStore } from "./content-tags"
import { contentTagsPrompt, runContentTagWorker } from "./content-tags-worker"

const now = Date.parse("2026-11-12T03:00:00Z")
const entry = (id: string, overrides: Partial<ContentTagEntry> = {}): ContentTagEntry => ({
  id,
  sourceKey: "feed/source",
  title: "Google 发布 Gemini Decision 1",
  description: "谷歌推出快速决策模型",
  content: null,
  url: `https://example.com/${id}`,
  publishedAt: "2026-11-11T12:00:00Z",
  read: false,
  ...overrides,
})
const connections: DatabaseSync[] = []
const setup = () => {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner: string | null = "owner"
  const tags = new ContentTagStore(db, () => owner)
  return {
    db,
    tags,
    changeOwner: (value: string | null) => {
      owner = value
    },
  }
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const db of connections.splice(0)) db.close()
})

describe("标签安全补领", () => {
  it("退避、同原文版本上限和全局节奏重启后仍然有效", () => {
    const { tags, db } = setup()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const one = entry("one")
    tags.enqueue([one], now)
    tags.finish(tags.claim(now)[0]!, null, undefined, true)
    expect(tags.claimRecovery(now + 5 * 60_000 - 1)).toEqual([])
    const mirror = { ...one, id: "mirror", sourceKey: "feed/other" }
    expect(tags.enqueue([mirror], now)[0]?.status).toBe("failed")
    expect(tags.claim(now)).toEqual([])
    const reopened = new ContentTagStore(db, () => "owner")
    const first = now + 5 * 60_000
    clock.mockReturnValue(first)
    const recover = reopened.claimRecovery(first)
    expect(recover).toHaveLength(1)
    const two = entry("two")
    reopened.enqueue([two], now)
    reopened.finish(reopened.claim(first)[0]!, null, undefined, true)
    reopened.finish(recover[0]!, null, undefined, true)
    expect(reopened.claimRecovery(first + 8 * 60_000)).toEqual([])
    const nextSlot = first + 15 * 60_000
    clock.mockReturnValue(nextSlot)
    const next = reopened.claimRecovery(nextSlot)
    expect(next.map((job) => job.entry.id)).toEqual(["two"])
    reopened.finish(next[0]!, [{ id: null, name: "另一项正常完成" }])
    const second = first + 30 * 60_000
    clock.mockReturnValue(second)
    const final = reopened.claimRecovery(second)
    expect(final).toHaveLength(1)
    reopened.finish(final[0]!, null, undefined, true)
    expect(reopened.claimRecovery(second + 86_400_000)).toEqual([])
    expect(reopened.query([one, mirror]).map((item) => item.status)).toEqual(["failed", "failed"])
  })

  it("补领中断结果不明时仍失败，不能因读态或规则版本刷新重发", () => {
    const { tags, db } = setup()
    vi.spyOn(Date, "now").mockReturnValue(now)
    const doc = entry("ambiguous")
    tags.enqueue([doc], now)
    tags.finish(tags.claim(now)[0]!, null, undefined, true)
    const claimAt = now + 5 * 60_000
    expect(tags.claimRecovery(claimAt)).toHaveLength(1)
    const restarted = new ContentTagStore(db, () => "owner")
    expect(restarted.claim(claimAt + 16 * 60_000)).toEqual([])
    expect(restarted.query([doc])[0]?.status).toBe("failed")
    expect(restarted.claimRecovery(claimAt + 16 * 60_000)).toEqual([])
  })

  it("范围不符的队头不会抢补领批次，且不修改文章读态", () => {
    const { db } = setup()
    let allowOld = true
    const tags = new ContentTagStore(db, () => "owner", {
      version: () => String(allowOld),
      allows: (_op, entry) => allowOld || entry.id !== "old",
      allowsPair: () => false,
      allowsGroup: () => false,
      allowsPublishedGroup: () => false,
      canHide: () => false,
    })
    vi.spyOn(Date, "now").mockReturnValue(now)
    const old = entry("old", { publishedAt: "2020-01-01T00:00:00Z" })
    const keep = entry("keep")
    tags.enqueue([old, keep], now)
    for (const job of tags.claim(now)) tags.finish(job, null, undefined, true)
    allowOld = false
    const claimAt = now + 5 * 60_000
    expect(tags.claimRecovery(claimAt).map((job) => job.entry.id)).toEqual(["keep"])
    expect(tags.query([old])[0]?.status).toBe("excluded")
    expect(db.prepare("SELECT DISTINCT read_state FROM content_tag_items").all()).toEqual([
      { read_state: 0 },
    ])
  })
})

describe("独立内容标签缓存和候选范围", () => {
  it("未读不设时间限制；已读只接受近48小时，未知读态和未来文章不处理", () => {
    expect(contentTagEligible(entry("old", { publishedAt: "2020-01-01T00:00:00Z" }), now)).toBe(
      true,
    )
    expect(
      contentTagEligible(entry("read", { read: true, publishedAt: "2026-11-10T03:00:00Z" }), now),
    ).toBe(true)
    expect(
      contentTagEligible(
        entry("old-read", { read: true, publishedAt: "2026-11-10T02:59:59Z" }),
        now,
      ),
    ).toBe(false)
    expect(contentTagEligible(entry("unknown", { read: null }), now)).toBe(false)
    expect(contentTagEligible(entry("future", { publishedAt: "2027-01-01T00:00:00Z" }), now)).toBe(
      false,
    )
  })

  it("相同内容和读态变化复用标签，不因列表缺正文再次付费", () => {
    const { tags } = setup()
    tags.enqueue([entry("one", { content: "<p>Gemini 的模型正文</p>" })], now)
    const job = tags.claim(now)[0]!
    tags.finish(job, [{ id: null, name: "Google 发布 Gemini Decision 1" }])
    const repeat = tags.enqueue([entry("one", { read: true })], now)
    expect(repeat[0]?.status).toBe("ready")
    expect(repeat[0]?.labels).toHaveLength(1)
    expect(tags.claim(now)).toHaveLength(0)
  })

  it("正文只是原简介时保留已发布的标签，增加正文事实时才重新排队", () => {
    const { tags, db } = setup()
    const original = entry("one")
    tags.enqueue([original], now)
    const job = tags.claim(now)[0]!
    tags.finish(job, [{ id: null, name: "Gemini Decision 发布" }])
    const [same] = tags.enqueue(
      [{ ...original, content: `<p>${original.description}</p>`, materialVersion: "body-synced" }],
      now,
    )
    expect(same).toMatchObject({ status: "ready", labels: [{ name: "Gemini Decision 发布" }] })
    expect(tags.claim(now)).toHaveLength(0)
    expect(
      db
        .prepare(
          "SELECT json_extract(payload,'$.materialVersion') AS version FROM content_tag_items",
        )
        .get()?.version,
    ).toBe("body-synced")
    expect(
      tags.enqueue(
        [{ ...original, content: `${original.description}。新增 API 正式开放。` }],
        now,
      )[0]?.status,
    ).toBe("pending")
  })

  it("兼容已经生成过标签的旧重复简介指纹，不在升级时重跑", () => {
    const { tags, db } = setup()
    const original = entry("one")
    const duplicate = { ...original, content: original.description }
    tags.enqueue([duplicate], now)
    const job = tags.claim(now)[0]!
    tags.finish(job, [{ id: null, name: "Gemini Decision 发布" }])
    const legacy = createHash("sha256")
      .update(
        JSON.stringify([
          CONTENT_TAG_VERSION,
          original.title,
          original.description,
          original.description,
        ]),
      )
      .digest("hex")
    // 模拟线上已经用旧算法保存、读到正文后重生成过的结果。
    db.prepare("UPDATE content_tag_items SET fingerprint=? WHERE item_id='one'").run(legacy)
    expect(tags.enqueue([duplicate], now)[0]?.status).toBe("ready")
    expect(db.prepare("SELECT fingerprint FROM content_tag_items").get()?.fingerprint).toBe(legacy)
    expect(tags.claim(now)).toHaveLength(0)
  })

  it("候选包括旧未读及近48小时已读，排除更旧已读和未知读态", () => {
    const { tags } = setup()
    for (const [id, date] of [
      ["old-unread", "2020-01-01T00:00:00Z"],
      ["recent-read", "2026-11-11T12:00:00Z"],
      ["old-read", "2020-01-01T00:00:00Z"],
      ["unknown", "2026-11-11T12:00:00Z"],
    ] as const) {
      tags.enqueue([entry(id, { publishedAt: date })], now)
      tags.finish(tags.claim(now)[0]!, [{ id: null, name: `Google Gemini ${id}` }])
    }
    tags.enqueue(
      [
        entry("recent-read", { read: true }),
        entry("old-read", { publishedAt: "2020-01-01T00:00:00Z", read: true }),
        entry("unknown", { read: null }),
        entry("next"),
      ],
      now,
    )
    const labels = tags.candidates(tags.claim(now), now).map((label) => label.name)
    expect(labels).toContain("Google Gemini old-unread")
    expect(labels).toContain("Google Gemini recent-read")
    expect(labels).not.toContain("Google Gemini old-read")
    expect(labels).not.toContain("Google Gemini unknown")
  })

  it("候选附带最多两条合格历史语境并合并同原文来源，标签视图仍只有ID和名称", () => {
    const { tags } = setup()
    const sources = [
      entry("old", { publishedAt: "2020-01-01T00:00:00Z", description: "旧传闻尚未任命" }),
      entry("recent", { description: "<p>正式公告</p>" }),
      entry("latest", { publishedAt: "2026-11-12T01:00:00Z", description: "最新履历" }),
    ]
    tags.enqueue([...sources, { ...sources[2]!, sourceKey: "list/mirror" }], now)
    for (const job of tags.claim(now)) tags.finish(job, [{ id: null, name: "Google Gemini事件" }])
    tags.enqueue([entry("next")], now)
    const candidate = tags.candidates(tags.claim(now), now)[0]!
    expect(candidate.examples).toHaveLength(2)
    expect(candidate.examples.map((item) => item.description)).toEqual(["最新履历", "正式公告"])
    expect(candidate.examples.every((item) => item.publishedAt && item.title)).toBe(true)
    expect(Object.keys(tags.query(sources)[0]!.labels[0]!)).toEqual(["id", "name"])
  })

  it("跨Feed同原文只领取一次并共享结果，保留各自读态", () => {
    const { tags } = setup()
    tags.enqueue([entry("one"), entry("one", { sourceKey: "list/another", read: true })], now)
    const jobs = tags.claim(now)
    expect(jobs).toHaveLength(1)
    tags.finish(jobs[0]!, [
      { id: null, name: "AI Agent成本控制" },
      { id: null, name: "OpenRouter Agent循环防护" },
    ])
    expect(tags.query([{ id: "one", sourceKey: "list/another" }])[0]?.labels).toHaveLength(2)
    expect(tags.claim(now)).toHaveLength(0)
  })

  it("正文变化或账号变化拒绝晚到结果，失败不在重复查询时自动重试", () => {
    const { tags, changeOwner } = setup()
    tags.enqueue([entry("one")], now)
    const stale = tags.claim(now)[0]!
    tags.enqueue([entry("one", { title: "新版标题" })], now)
    tags.finish(stale, [{ id: null, name: "旧标签" }])
    expect(tags.query([entry("one")])[0]?.status).toBe("pending")
    const fresh = tags.claim(now)[0]!
    changeOwner("another")
    tags.finish(fresh, [{ id: null, name: "其他账号" }])
    expect(tags.query([entry("one")])[0]?.status).toBe("missing")
    changeOwner("owner")
    tags.finish(fresh, null)
    tags.enqueue([entry("one", { title: "新版标题" })], now)
    expect(tags.claim(now)).toHaveLength(0)
    expect(tags.query([entry("one")])[0]?.status).toBe("failed")
  })

  it("空格与标点近似名称复用同一ID，过滤旧评价性标签", () => {
    const { tags } = setup()
    tags.enqueue([entry("one")], now)
    tags.finish(tags.claim(now)[0]!, [{ id: null, name: "AI Agent成本控制" }])
    tags.enqueue([entry("two")], now)
    tags.finish(tags.claim(now)[0]!, [
      { id: null, name: "AI Agent 成本控制" },
      { id: null, name: "有据分析" },
    ])
    expect(tags.query([entry("two")])[0]?.labels).toEqual(tags.query([entry("one")])[0]?.labels)
  })

  it("标签提示不包含旧规则任务，模型调用小批量且成功缓存不再调用", async () => {
    const { tags } = setup()
    tags.enqueue([entry("one")], Date.now())
    let calls = 0
    const options = {
      tags,
      aiConfig: new AIConfigStore("/tmp/folo-content-tags-test-no-config.json"),
      runtimeDir: "/tmp/unused-content-tags",
      signal: new AbortController().signal,
      execute: async <T>() => {
        calls++
        return {
          result: {
            items: [
              {
                key: "0",
                labels: [{ id: null, name: "Google 发布 Gemini Decision 1" }],
                roundup: {
                  // 缓存测试只提供列表材料，模型同时返回事件待判。
                  topic: null,
                  event: null,
                  needsEvidence: true,
                  section: null,
                  people: [],
                  organizations: ["Google"],
                },
              },
            ],
          } as T,
          model: "test",
          durationMs: 1,
          usage: null,
          toolCalls: 0,
        }
      },
    }
    vi.spyOn(options.aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
    await runContentTagWorker(options)
    await runContentTagWorker(options)
    expect(calls).toBe(1)
    expect(tags.query([entry("one")])[0]?.status).toBe("ready")
    expect(contentTagsPrompt([], [])).toContain("只做标签")
  })

  it("人工校正不连带改名共享标签的其他文章，索引与缓存直接复用", () => {
    const { tags, db, changeOwner } = setup()
    tags.enqueue([entry("memo"), entry("market", { title: "市场日报" })], now)
    for (const job of tags.claim(now))
      tags.finish(job, [{ id: null, name: "AI投资回报与风险评估" }])
    const row = db.prepare("SELECT fingerprint FROM content_tag_items WHERE item_id='memo'").get()!
    const ref = {
      id: "memo",
      sourceKey: "feed/source",
      expectedFingerprint: String(row.fingerprint),
    }
    expect(
      tags.replaceReviewedLabels({ ...ref, expectedFingerprint: "stale" }, ["橡树资本AI备忘录"]),
    ).toBe(false)
    expect(tags.replaceReviewedLabels(ref, ["橡树资本AI备忘录"])).toBe(true)
    expect(tags.query([entry("memo")])[0]?.labels.map((label) => label.name)).toEqual([
      "橡树资本AI备忘录",
    ])
    expect(tags.query([entry("market")])[0]?.labels.map((label) => label.name)).toEqual([
      "AI投资回报与风险评估",
    ])
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM content_tag_members m JOIN content_tag_labels l ON m.label_id=l.id AND m.owner_id=l.owner_id WHERE m.item_id='memo' AND l.name='橡树资本AI备忘录'",
        )
        .get()?.n,
    ).toBe(1)
    expect(tags.enqueue([entry("memo")], now)[0]?.labels[0]?.name).toBe("橡树资本AI备忘录")
    expect(tags.claim(now)).toHaveLength(0)
    changeOwner("another")
    expect(tags.replaceReviewedLabels(ref, ["不应写入"])).toBe(false)
  })

  it("同一原文跨Feed的人工校正保持一致，不扩大到其他正文版本", () => {
    const { tags, db } = setup()
    tags.enqueue([entry("one"), entry("one", { sourceKey: "list/another" })], now)
    tags.finish(tags.claim(now)[0]!, [
      { id: null, name: "OpenAI算力投入与ChatGPT增长" },
      { id: null, name: "AI产品用户留存" },
    ])
    const row = db.prepare("SELECT fingerprint FROM content_tag_items LIMIT 1").get()!
    tags.replaceReviewedLabels(
      { id: "one", sourceKey: "feed/source", expectedFingerprint: String(row.fingerprint) },
      ["奥特曼访谈"],
    )
    expect(
      tags.query([{ id: "one", sourceKey: "list/another" }])[0]?.labels.map((label) => label.name),
    ).toEqual(["奥特曼访谈"])
  })
})

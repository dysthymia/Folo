import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

import type { ConditionSet } from "@follow/information-core"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { CodexJsonOptions } from "./codex"
import type { ContentDedupePair } from "./content-dedupe"
import { ContentDedupeStore, contentDedupeTitleKeySql } from "./content-dedupe"
import { contentDedupeEvidence } from "./content-dedupe-evidence"
import { contentDedupeReadingPolicy, runContentDedupeWorker } from "./content-dedupe-worker"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"
import type { FoloReader, SourceEntry } from "./folo"
import { processingApi } from "./processing-api"
import type { SemanticDuplicateEvaluation } from "./semantic-dedupe"
import { evaluateSemanticDuplicateCandidates } from "./semantic-dedupe"
import { Store } from "./store"

const now = Date.parse("2026-11-12T07:00:00Z")
const connections: Array<{ close: () => void }> = []
afterEach(() => {
  vi.useRealTimers()
  for (const db of connections.splice(0)) db.close()
})
const entry = (id: string, extra: Partial<ContentTagEntry> = {}): ContentTagEntry => ({
  id,
  sourceKey: "feed/news",
  title: "同一标题",
  url: `https://example.com/${id}`,
  publishedAt: "2026-11-12T06:00:00Z",
  read: false,
  description: "",
  ...extra,
})
function setup() {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner = "owner"
  const tags = new ContentTagStore(db, () => owner)
  const dedupe = new ContentDedupeStore(db, () => owner)
  const tag = (value: ContentTagEntry, names = ["OpenRouter循环防护"]) => {
    tags.enqueue([value], now)
    const job = tags.claim(now)[0]
    if (job)
      tags.finish(
        job,
        names.map((name) => ({ id: null, name })),
      )
  }
  return {
    db,
    tags,
    dedupe,
    tag,
    changeOwner: (value: string) => {
      owner = value
    },
  }
}
// 真实 Store 始终执行已发布授权，集成夹具必须显式启用来源、规则与总开关。
function enableContentDedupe(store: Store) {
  store.replaceSources(
    [{ key: "feed/news", kind: "feed", id: "news", title: "测试新闻源", view: 0, category: null }],
    new Date(now).toISOString(),
  )
  store.schedule.save(
    {
      sourceKeys: [],
      scope: { mode: "rules" },
      historySince: "2020-01-01T00:00:00Z",
      timeZone: "UTC",
      enabled: true,
    },
    store.schedule.snapshot().revision,
  )
  const draft = store.automation.draft()
  const scope: ConditionSet = {
    anyOf: [{ allOf: [{ field: "source_id", operator: "in", value: ["feed/news"] }] }],
  }
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          id: "content-dedupe-test",
          ownerId: "owner",
          name: "新去重测试",
          enabled: true,
          order: 0,
          version: 1,
          executionLocation: "processing_service",
          when: scope,
          actions: [{ type: "ai_dedupe", engine: "content", scope }],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
}

const positive = (
  pair: ContentDedupePair,
  keep = pair.items[0],
  hide = pair.items[1],
): SemanticDuplicateEvaluation => {
  // 这类存储测试模拟已核验全文后的模型输出，缺失材料保护另行测试。
  for (const item of pair.items) item.material ??= { ...item.entry, content: "完整正文" }
  return {
    pairKey: pair.key,
    duplicate: true,
    confidence: 1,
    status: "decided",
    verdict: "equivalent",
    keepEntryId: keep.entry.id,
    hideEntryId: hide.entry.id,
    reason: "完整正文事实等价",
  }
}

it.each(["corrected", "repeated-conflict", "different"] as const)(
  "条目 ID 协议与有限补判：%s",
  async (outcome) => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const store = new Store(":memory:")
    connections.push(store)
    store.bindOwner("owner")
    enableContentDedupe(store)
    const title = "Ink 稳定币市值一周增加 68.52%，锁仓金额一周增加 56.75%"
    const short = entry("a-short", { title, publishedAt: "2026-11-12T06:37:43Z" })
    const long = entry("z-long", { title, publishedAt: "2026-11-12T06:37:13Z" })
    const common = "Ink 稳定币市值为 5.39 亿美元，较 11 月 17 日增加 68.52%。"
    const extra = "Ink 锁仓金额为 4.61 亿美元，较 11 月 17 日增加 56.75%。"
    const otherExtra = "平台新增面向机构的存款资格限制。"
    store.contentTags.enqueue([short, long], now)
    const detail = vi.fn(async (_source: unknown, value: SourceEntry) => ({
      ...value,
      content: `<p>${common}</p>${
        value.id === long.id
          ? `<p>${extra}</p>`
          : outcome === "different"
            ? `<p>${otherExtra}</p>`
            : ""
      }`,
    }))
    const reader = {
      detail,
      hydrateLinkedMaterials: async (value: SourceEntry) => value,
    }
    const prompts: string[] = []
    const evaluate: typeof evaluateSemanticDuplicateCandidates = (input) =>
      evaluateSemanticDuplicateCandidates({
        ...input,
        execute: async <T>(request: CodexJsonOptions<T>) => {
          prompts.push(request.prompt)
          const [candidate] = input.candidates
          // 正文数组从短讯开始，默认保留方向从完整篇开始。新请求不发送默认方向。
          expect(candidate?.entries.map((row) => row.itemId)).toEqual([short.id, long.id])
          expect(candidate?.keepEntryId).toBe(long.id)
          expect(request.prompt).not.toContain('"keepEntryId"')
          expect(request.prompt).not.toContain("first_contains_second")
          const covering = input.review && outcome === "corrected" ? long.id : short.id
          const result: unknown = {
            results: [
              {
                pairKey: candidate!.pairKey,
                confidence: 0.99,
                reason: "核对属于各自文章的新增事实",
                relation: outcome === "different" ? "different" : "contains",
                coveringEntryId: outcome === "different" ? null : covering,
                uniqueFacts:
                  outcome === "different"
                    ? [
                        { entryId: long.id, quote: extra },
                        { entryId: short.id, quote: otherExtra },
                      ]
                    : [{ entryId: covering, quote: extra }],
              },
            ],
          }
          if (!request.validate(result)) throw new Error("测试结果不符合条目 ID 协议")
          return { result, model: request.model, durationMs: 1, usage: null, toolCalls: 0 }
        },
      })
    const options = {
      store,
      reader: async () => reader as unknown as FoloReader,
      aiConfig: {
        read: async () => ({ model: "test", provider: "codex" }),
        execution: async () => undefined,
      } as unknown as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      evaluate,
    }
    await runContentDedupeWorker(options)
    const roles = store.contentDedupe.roles()
    if (outcome === "corrected") {
      expect(roles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ itemId: long.id, kind: "keeper", relatedEntryIds: [short.id] }),
          expect.objectContaining({ itemId: short.id, kind: "merged", relatedEntryIds: [long.id] }),
        ]),
      )
    } else {
      expect(roles).toEqual([])
    }
    const expectedCalls = outcome === "different" ? 1 : 2
    expect(prompts).toHaveLength(expectedCalls)
    expect(prompts[1]?.includes("前次结果的文章身份或引文归属冲突") ?? false).toBe(
      expectedCalls === 2,
    )
    expect(detail).toHaveBeenCalledTimes(2)
    await runContentDedupeWorker(options)
    expect(prompts).toHaveLength(expectedCalls)
  },
)

describe("标签驱动的独立去重", () => {
  it("历史未读及近48小时已读参加，过期已读、未知读态和不同标签不参加", () => {
    const { tag, dedupe } = setup()
    tag(entry("old-unread", { publishedAt: "2020-01-01T00:00:00Z" }))
    tag(entry("recent-read", { read: true }))
    tag(entry("old-read", { read: true, publishedAt: "2020-01-01T00:00:00Z" }))
    tag(entry("unknown", { read: null }))
    tag(entry("different"), ["OpenAI模型发布"])
    tag(entry("new"))
    dedupe.plan(now)
    const ids = dedupe.claim(now).flatMap((pair) => pair.items.map((item) => item.entry.id))
    expect(ids).toContain("old-unread")
    expect(ids).toContain("recent-read")
    expect(ids).not.toContain("old-read")
    expect(ids).not.toContain("unknown")
    expect(ids).not.toContain("different")
    // 标签相同不直接产生角色，必须等待正文核验结果。
    expect(dedupe.roles()).toEqual([])
  })

  it("读态更新不重复比较；确定不重复、失败和中断结果持久缓存", () => {
    const { tag, dedupe, tags } = setup()
    tag(entry("a"))
    tag(entry("b"))
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    dedupe.finish(pair, { ...positive(pair), duplicate: false, verdict: "different" })
    tags.enqueue([entry("a", { read: true })], now)
    dedupe.plan(now)
    expect(dedupe.claim(now)).toEqual([])
    tag(entry("c"))
    dedupe.plan(now)
    for (const next of dedupe.claim(now)) dedupe.finish(next, null)
    expect(dedupe.claim(now + 1_000_000)).toEqual([])
  })

  it("跨Feed/List的同一对只比较一次，人工恢复及版本守卫不会误用旧结果", () => {
    const { tag, dedupe, tags } = setup()
    tag(entry("a"))
    tag(entry("b"))
    tag(entry("a", { sourceKey: "list/news" }))
    tag(entry("b", { sourceKey: "list/news" }))
    dedupe.plan(now)
    const pairs = dedupe.claim(now)
    expect(pairs).toHaveLength(1)
    const pair = pairs[0]!
    dedupe.finish(pair, positive(pair))
    const keeper = dedupe.roles().find((role) => role.kind === "keeper")!
    const group = dedupe.group(keeper.inputSeq, { offset: 0, limit: 20 })
    expect(group.members).toHaveLength(1)
    expect(() => dedupe.restore(group.members[0]!.inputSeq!, "0".repeat(64))).toThrow(
      "revision_conflict",
    )
    dedupe.restore(group.members[0]!.inputSeq!, group.fingerprint)
    expect(dedupe.roles().find((role) => role.itemId === group.members[0]!.itemId)?.kind).toBe(
      "restored",
    )
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(false)
    tags.enqueue([entry("a", { content: "新的正文版本" })], now)
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(false)
  })

  it("后台回包不能发布已换代标签或另一个账号的关系", () => {
    const { tag, tags, dedupe, changeOwner } = setup()
    tag(entry("a"))
    tag(entry("b"))
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    tags.enqueue([entry("a", { title: "不同的事件" })], now)
    dedupe.finish(pair, positive(pair))
    expect(dedupe.roles()).toEqual([])
    changeOwner("someone-else")
    expect(dedupe.claim(now)).toEqual([])
    expect(dedupe.roles()).toEqual([])
  })

  it("完整材料版本变化只使去重重新排队，标签缓存和旧失败结果互不干扰", () => {
    const { tag, tags, dedupe } = setup()
    tag(entry("a", { materialVersion: "full-v1" }))
    tag(entry("b"))
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    dedupe.finish(pair, positive(pair))
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(true)
    tags.enqueue([entry("a", { materialVersion: "full-v2" })], now)
    expect(tags.claim(now)).toEqual([])
    expect(dedupe.roles()).toEqual([])
    dedupe.plan(now)
    expect(dedupe.claim(now)).toHaveLength(1)
  })

  it("领取前重新核对读态，排队后的过期已读不能继续作为参考", () => {
    const { tag, tags, dedupe } = setup()
    tag(entry("old", { publishedAt: "2020-01-01T00:00:00Z" }))
    tag(entry("new"))
    dedupe.plan(now)
    tags.enqueue([entry("old", { publishedAt: "2020-01-01T00:00:00Z", read: true })], now)
    expect(dedupe.claim(now)).toEqual([])
    tags.enqueue([entry("old", { publishedAt: "2020-01-01T00:00:00Z", read: false })], now)
    dedupe.plan(now)
    expect(dedupe.claim(now)).toHaveLength(1)
  })

  it("包含链可查看全部成员且成环结果不会隐藏全部代表", () => {
    const { tag, dedupe } = setup()
    for (const id of ["a", "b", "c"]) tag(entry(id))
    dedupe.plan(now)
    const pairs = dedupe.claim(now)
    for (const pair of pairs) dedupe.finish(pair, positive(pair))
    expect(dedupe.roles().filter((role) => role.kind === "keeper")).toHaveLength(1)
    const keeper = dedupe.roles().find((role) => role.kind === "keeper")!
    expect(dedupe.group(keeper.inputSeq, { offset: 0, limit: 20 }).total).toBe(2)
  })
})

it("已读只作参考：等价保留已读，未读有新增信息时双方保留", () => {
  const { tag, dedupe } = setup()
  tag(entry("read", { read: true }))
  tag(entry("unread"))
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  for (const item of pair.items) item.material = { ...item.entry, content: "完整原文" }
  const read = pair.items.find((item) => item.entry.read)!
  const unread = pair.items.find((item) => !item.entry.read)!
  expect(contentDedupeReadingPolicy(pair, positive(pair, unread, read))).toMatchObject({
    keepEntryId: "read",
    hideEntryId: "unread",
  })
  expect(
    contentDedupeReadingPolicy(pair, {
      ...positive(pair, unread, read),
      verdict: "first_contains_second",
    }).duplicate,
  ).toBe(false)
})

it("RSS阅读全文预览和未核验图片不能冒充完整材料", () => {
  const { tag, dedupe } = setup()
  tag(entry("a"))
  tag(entry("b"))
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  const item = pair.items[0]
  item.material = {
    ...item.entry,
    content: `<p>这只是预览。</p><a href="${item.entry.url}">阅读全文</a>`,
  }
  expect(contentDedupeEvidence(item).contentComplete).toBe(false)
  expect(contentDedupeEvidence(item).textContentComplete).toBe(false)
  item.material = { ...item.entry, content: '<p>文字相同但图表尚未核验。</p><img src="chart.png">' }
  expect(contentDedupeEvidence(item).contentComplete).toBe(false)
  expect(contentDedupeEvidence(item).textContentComplete).toBe(true)
  // 上游媒体元数据保留尚未核验的图片，不能反推已取得的正文仍是预览。
  item.material = { ...item.entry, content: "报道已提供完整文字。", imageCount: 1, mediaLength: 1 }
  expect(contentDedupeEvidence(item)).toMatchObject({
    contentComplete: false,
    textContentComplete: true,
  })
})

it("双方有完整文字但图片未核验时保留双方，不调用模型也不冒充全文等价", async () => {
  vi.useFakeTimers().setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  for (const id of ["a", "b"]) {
    store.contentTags.enqueue([entry(id)], now)
    store.contentTags.finish(store.contentTags.claim(now)[0]!, [{ id: null, name: "管理层交接" }])
  }
  const reader = {
    detail: vi.fn(async (_source: unknown, value: SourceEntry) => ({
      ...value,
      content: '<p>董事会宣布管理层交接，现任财务官临时接任。</p><img src="notice.png">',
    })),
    hydrateLinkedMaterials: async (value: SourceEntry) => value,
  }
  const evaluate = vi.fn()
  const result = await runContentDedupeWorker({
    store,
    reader: async () => reader as unknown as FoloReader,
    aiConfig: {} as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
    runtimeDir: "/tmp",
    signal: new AbortController().signal,
    evaluate,
  })
  // 相同文字不能证明两篇公告截图都没有新增事实，完整材料不足的判断发生在模型调用前。
  expect(result).toEqual({ processed: 1, modelPairs: 0 })
  expect(evaluate).not.toHaveBeenCalled()
  expect(store.contentDedupe.roles()).toEqual([])
  expect(reader.detail).toHaveBeenCalledTimes(2)
})

it("同标签不同内容比较发送完整正文，并以低预算和完整批次约束保存否定结果", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  for (const id of ["a", "b"]) {
    store.contentTags.enqueue([entry(id)], now)
    store.contentTags.finish(store.contentTags.claim(now)[0]!, [
      { id: null, name: "AI Agent成本控制" },
    ])
  }
  const reader = {
    detail: vi.fn(async (_source: unknown, value: SourceEntry) => ({
      ...value,
      content: `<p>${"正文".repeat(2000)}${value.id}的独有事实</p>`,
    })),
    hydrateLinkedMaterials: async (value: SourceEntry) => value,
  }
  const evaluate = vi.fn(
    async (
      input: Parameters<NonNullable<Parameters<typeof runContentDedupeWorker>[0]["evaluate"]>>[0],
    ) => ({
      evaluations: input.candidates.map((value) => ({
        pairKey: value.pairKey,
        duplicate: false,
        confidence: 1,
        status: "decided" as const,
        keepEntryId: null,
        hideEntryId: null,
        reason: "不同内容",
        verdict: "different" as const,
      })),
      model: "test",
      provider: "codex" as const,
      usage: null,
      durationMs: 1,
      executed: true,
    }),
  )
  const aiConfig = {
    read: async () => ({ model: "test", provider: "codex", reasoningEffort: "high" }),
    execution: async () => undefined,
  } as unknown as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"]
  const options = {
    store,
    reader: async () => reader as unknown as FoloReader,
    aiConfig,
    runtimeDir: "/tmp",
    signal: new AbortController().signal,
    evaluate,
  }
  await runContentDedupeWorker(options)
  expect(evaluate).toHaveBeenCalledTimes(1)
  const request = evaluate.mock.calls[0]![0]
  expect(request.aiConfig.reasoningEffort).toBe("low")
  expect(request.requireAllResults).toBe(true)
  expect(request.candidates[0]!.entries[0].content).toContain("独有事实")
  expect(store.contentDedupe.roles()).toEqual([])
  await runContentDedupeWorker(options)
  expect(evaluate).toHaveBeenCalledTimes(1)
})

it("完整正文相同不调用模型，缺正文或提取失败不隐藏且不反复付费", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  for (const id of ["a", "b"]) {
    store.contentTags.enqueue([entry(id)], now)
    store.contentTags.finish(store.contentTags.claim(now)[0]!, [
      { id: null, name: "OpenRouter循环防护" },
    ])
  }
  const reader = {
    detail: vi.fn(async (_source: unknown, value: SourceEntry) => ({
      ...value,
      content: "<p>同一篇完整正文</p>",
    })),
    hydrateLinkedMaterials: vi.fn(async (value: SourceEntry) => value),
  }
  const evaluate = vi.fn()
  const options = {
    store,
    reader: async () => reader as unknown as FoloReader,
    aiConfig: {} as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
    runtimeDir: "/tmp",
    signal: new AbortController().signal,
    evaluate,
  }
  await runContentDedupeWorker(options)
  expect(evaluate).not.toHaveBeenCalled()
  expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(true)
  await runContentDedupeWorker(options)
  expect(reader.detail).toHaveBeenCalledTimes(2)
  // 新文章提取失败时仅记录失败，不调用模型，也不影响已有重复组。
  store.contentTags.enqueue([entry("missing")], now)
  store.contentTags.finish(store.contentTags.claim(now)[0]!, [
    { id: null, name: "OpenRouter循环防护" },
  ])
  reader.detail.mockRejectedValueOnce(new Error("upstream"))
  await runContentDedupeWorker(options)
  expect(evaluate).not.toHaveBeenCalled()
  expect(store.contentDedupe.roles().some((role) => role.itemId === "missing")).toBe(false)
  const calls = reader.detail.mock.calls.length
  await runContentDedupeWorker(options)
  expect(reader.detail).toHaveBeenCalledTimes(calls)
  expect(store.schedule.pendingTriggers()).toEqual([])
  expect(store.automation.inputs()).toEqual([])
})

it("新接口要求登录，恢复仅接受当前重复组的指纹", () => {
  const store = new Store(":memory:")
  connections.push(store)
  expect(() => processingApi(store, "GET", "/processing/content-dedupe/roles", undefined)).toThrow(
    "owner_required",
  )
  store.bindOwner("owner")
  expect(processingApi(store, "GET", "/processing/content-dedupe/roles", undefined)).toEqual({
    roles: [],
  })
  expect(() =>
    processingApi(store, "POST", "/processing/content-dedupe/entries/1/restore", {
      expectedFingerprint: "bad",
    }),
  ).toThrow()
})

// 同标题只是提前召回入口；完整材料、授权、读态和持久缓存仍使用同一套保护。
describe("同标题快速通道", () => {
  const title = "American Bitcoin 以比特币抵押获 FalconX 1.5 亿美元循环信贷额度"
  it("标签未完成即可召回规范化同标题，空泛短标题仍等待标签", () => {
    const { tags, dedupe } = setup()
    tags.enqueue(
      [
        entry("a", { title }),
        entry("b", {
          title: title.replace("1.5", "１．５").replaceAll(" ", "  "),
          sourceKey: "feed/other",
        }),
        entry("c", { title: title.replace("1.5", "15") }),
        entry("short-a", { title: "快讯" }),
        entry("short-b", { title: "快讯" }),
      ],
      now,
    )
    expect(tags.query([{ id: "a", sourceKey: "feed/news" }])[0]!.status).toBe("pending")
    expect(dedupe.plan(now)).toBe(1)
    expect(dedupe.roles()).toEqual([])
    const pair = dedupe.claim(now)[0]!
    expect(pair.items.map((item) => item.entry.id).sort()).toEqual(["a", "b"])
    dedupe.finish(pair, positive(pair))
    expect(dedupe.roles().filter((role) => role.kind === "merged")).toHaveLength(1)
  })
  it("同标题无需共享标签；超过48小时的未读参与，旧已读及未知读态不参与", () => {
    const { tag, tags, dedupe } = setup()
    tag(entry("a", { title, publishedAt: "2020-01-01T00:00:00Z" }), ["标签一"])
    tag(entry("b", { title, read: true }), ["标签二"])
    tags.enqueue(
      [
        entry("old-read", { title, read: true, publishedAt: "2020-01-01T00:00:00Z" }),
        entry("unknown", { title, read: null }),
        entry("future", { title, publishedAt: "2030-01-01T00:00:00Z" }),
      ],
      now,
    )
    dedupe.plan(now)
    const pairs = dedupe.claim(now)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]!.items.map((item) => item.entry.id).sort()).toEqual(["a", "b"])
  })
  it.each([true, false])("完整正文一致=%s，标签补全与重新打开均不重复比较", async (same) => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const store = new Store(":memory:")
    connections.push(store)
    store.bindOwner("owner")
    enableContentDedupe(store)
    store.contentTags.enqueue([entry("a", { title }), entry("b", { title })], now)
    const reader = {
      detail: vi.fn(async (_source: unknown, value: SourceEntry) => ({
        ...value,
        content: `<p>完整报道：信贷金额为${same || value.id === "a" ? "1.5" : "15"}亿美元。</p>`,
      })),
      hydrateLinkedMaterials: async (value: SourceEntry) => value,
    }
    const evaluate = vi.fn(
      async (
        input: Parameters<NonNullable<Parameters<typeof runContentDedupeWorker>[0]["evaluate"]>>[0],
      ) => ({
        evaluations: input.candidates.map((value) => ({
          pairKey: value.pairKey,
          duplicate: false,
          confidence: 1,
          status: "decided" as const,
          keepEntryId: null,
          hideEntryId: null,
          reason: "金额不同",
          verdict: "different" as const,
        })),
        model: "test",
        provider: "codex" as const,
        usage: null,
        durationMs: 1,
        executed: true,
      }),
    )
    const aiConfig = {
      read: async () => ({ model: "test", provider: "codex", reasoningEffort: "low" }),
      execution: async () => undefined,
    } as unknown as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"]
    const options = {
      store,
      reader: async () => reader as unknown as FoloReader,
      aiConfig,
      runtimeDir: "/tmp",
      signal: new AbortController().signal,
      evaluate,
    }
    await runContentDedupeWorker(options)
    expect(reader.detail).toHaveBeenCalledTimes(2)
    expect(evaluate).toHaveBeenCalledTimes(same ? 0 : 1)
    expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(same)
    for (const [index, job] of store.contentTags.claim(now).entries())
      store.contentTags.finish(job, [{ id: null, name: `补全标签${index}` }])
    await runContentDedupeWorker(options)
    await runContentDedupeWorker(options)
    expect(reader.detail).toHaveBeenCalledTimes(2)
    expect(evaluate).toHaveBeenCalledTimes(same ? 0 : 1)
    expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(same)
  })
  it("未完成标签的同标题比较也服从原规则、暂停与人工恢复", () => {
    const store = new Store(":memory:")
    connections.push(store)
    store.bindOwner("owner")
    enableContentDedupe(store)
    store.contentTags.enqueue(
      [
        entry("a", { title }),
        entry("b", { title }),
        entry("outside", { title, sourceKey: "feed/outside" }),
      ],
      now,
    )
    store.contentDedupe.plan(now)
    const pair = store.contentDedupe.claim(now)[0]!
    expect(pair.items.every((item) => item.entry.sourceKey === "feed/news")).toBe(true)
    store.contentDedupe.finish(pair, positive(pair))
    const keeper = store.contentDedupe.roles().find((role) => role.kind === "keeper")!
    const merged = store.contentDedupe.roles().find((role) => role.kind === "merged")!
    store.contentDedupe.restore(
      merged.inputSeq,
      store.contentDedupe.group(keeper.inputSeq, { offset: 0, limit: 20 }).fingerprint,
    )
    expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(false)
    const schedule = store.schedule.snapshot()
    store.schedule.save({ ...schedule.config!, enabled: false }, schedule.revision)
    store.contentTags.enqueue([entry("c", { title })], now)
    store.contentDedupe.plan(now)
    expect(store.contentDedupe.claim(now)).toEqual([])
    expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(false)
  })
  it("正文换代立即使旧关系失效；相同标题不覆盖截断全文或未核验附件", () => {
    const { tags, dedupe } = setup()
    tags.enqueue([entry("a", { title }), entry("b", { title })], now)
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    const result = positive(pair)
    pair.items[1].material = {
      ...pair.items[1].entry,
      content: '<p>摘要</p><a href="https://example.com/b">阅读全文</a>',
    }
    dedupe.finish(pair, result)
    expect(dedupe.roles()).toEqual([])
    tags.enqueue([entry("a", { title, materialVersion: "changed" })], now)
    dedupe.plan(now)
    const next = dedupe.claim(now)[0]!
    next.items[1].material = {
      ...next.items[1].entry,
      content: '<img src="https://example.com/image.jpg">正文',
    }
    dedupe.finish(next, {
      ...positive(next),
      hideEntryId: next.items[1].entry.id,
      keepEntryId: next.items[0].entry.id,
    })
    expect(dedupe.roles()).toEqual([])
  })
  it("标题查询使用索引；重建Store不重复导入既有候选", () => {
    const { db, tags, dedupe } = setup()
    tags.enqueue([entry("a", { title }), entry("b", { title })], now)
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    dedupe.finish(pair, { ...positive(pair), duplicate: false, verdict: "different" })
    const plans = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM content_tag_items
      WHERE owner_id=? AND length(json_extract(payload,'$.title'))>=8 AND ${contentDedupeTitleKeySql()}=?
      AND read_state=? AND published_at>=? AND published_at<=? AND item_id<>?
      ORDER BY published_at DESC,source_key,item_id LIMIT 16`,
      )
      .all(
        "owner",
        title.replaceAll(/[ :,;、]/gu, ""),
        0,
        "0000-01-01T00:00:00.000Z",
        new Date(now).toISOString(),
        "a",
      )
    expect(
      plans.some((row) =>
        String(row.detail).includes("USING INDEX content_dedupe_title_reference"),
      ),
    ).toBe(true)
    const reopened = new ContentDedupeStore(db, () => "owner")
    expect(reopened.plan(now)).toBe(0)
    expect(reopened.claim(now)).toEqual([])
  })
})

it("旧库升级只接入既有同标题未读，旧ready触发器替换为增量标题触发器", () => {
  const { db, tags } = setup()
  db.exec(`DELETE FROM content_dedupe_meta WHERE key='title-queue-v1';
    DROP TRIGGER content_dedupe_tag_insert; DROP TRIGGER content_dedupe_tag_update;
    CREATE TRIGGER content_dedupe_tag_insert AFTER INSERT ON content_tag_items WHEN NEW.status='ready'
    BEGIN INSERT OR IGNORE INTO content_dedupe_queue VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,1); END;`)
  const title = "American Bitcoin 与 FalconX 循环信贷额度"
  tags.enqueue(
    [
      entry("old-a", { title }),
      entry("old-b", { title }),
      entry("unique", { title: "一条不同标题且未完成标签的文章" }),
    ],
    now,
  )
  expect(db.prepare("SELECT COUNT(*) AS n FROM content_dedupe_queue").get()!.n).toBe(0)
  const upgraded = new ContentDedupeStore(db, () => "owner")
  expect(db.prepare("SELECT COUNT(*) AS n FROM content_dedupe_queue").get()!.n).toBe(2)
  upgraded.plan(now)
  const pair = upgraded.claim(now)[0]!
  upgraded.finish(pair, { ...positive(pair), duplicate: false, verdict: "different" })
  tags.enqueue([entry("new-c", { title })], now)
  expect(db.prepare("SELECT item_id FROM content_dedupe_queue").get()!.item_id).toBe("new-c")
  const reopened = new ContentDedupeStore(db, () => "owner")
  expect(db.prepare("SELECT COUNT(*) AS n FROM content_dedupe_queue").get()!.n).toBe(1)
  expect(reopened.plan(now)).toBe(2)
})

// 截图中的冒号与逗号不能阻断召回，小数点和百分比仍须严格区分。
it("标题分隔标点差异可召回，金额和百分比差异不当作同标题", () => {
  const { tags, dedupe } = setup()
  const title = "美股加密股开盘集体重挫：Strategy 跌近 8%，Circle 跌超 7%"
  tags.enqueue(
    [
      entry("colon", { title }),
      entry("comma", { title: title.replace("：", "，") }),
      entry("number", { title: title.replace("8%", "18%") }),
      entry("decimal", { title: title.replace("8%", "0.8%") }),
    ],
    now,
  )
  expect(dedupe.plan(now)).toBe(1)
  expect(
    dedupe
      .claim(now)[0]!
      .items.map((item) => item.entry.id)
      .sort(),
  ).toEqual(["colon", "comma"])
})

it("旧精确标题索引升级后重评标点不同的既有未读，保留两篇已读不付费策略", () => {
  const { db, tags } = setup()
  const title = "美股加密股开盘集体重挫：Strategy 跌近 8%"
  tags.enqueue([entry("a", { title }), entry("b", { title: title.replace("：", "，") })], now)
  db.exec(`DELETE FROM content_dedupe_queue; DELETE FROM content_dedupe_meta WHERE key='title-key-v2';
    DROP INDEX content_dedupe_title_reference;
    CREATE INDEX content_dedupe_title_reference ON content_tag_items(owner_id,json_extract(payload,'$.title'),read_state,published_at);`)
  const upgraded = new ContentDedupeStore(db, () => "owner")
  expect(db.prepare("SELECT COUNT(*) AS n FROM content_dedupe_queue").get()!.n).toBe(2)
  upgraded.plan(now)
  expect(upgraded.claim(now)).toHaveLength(1)
  tags.enqueue(
    [
      entry("a", { title, read: true }),
      entry("b", { title: title.replace("：", "，"), read: true }),
    ],
    now,
  )
  upgraded.plan(now)
  expect(upgraded.claim(now)).toEqual([])
})

// 先进入队列的较新报道不能挡住后来预取到的更早未读。
it("积压超过一批时优先给最早未读规划比较", () => {
  const { tags, dedupe, db } = setup()
  tags.enqueue(
    Array.from({ length: 30 }, (_, i) => entry(`recent-${i}`, { title: `最近未读唯一新闻${i}` })),
    now,
  )
  tags.enqueue(
    [
      entry("early-a", {
        title: "Cyber跨链桥恢复运行，五条主网支持14条路线",
        publishedAt: "2026-11-04T00:00:00Z",
      }),
      entry("early-b", {
        title: "Cyber跨链桥恢复运行：五条主网支持14条路线",
        publishedAt: "2026-11-04T00:00:00Z",
      }),
    ],
    now,
  )
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  expect(pair.items.map((item) => item.entry.id).sort()).toEqual(["early-a", "early-b"])
  expect(db.prepare("SELECT COUNT(*) AS n FROM content_dedupe_queue").get()!.n).toBeGreaterThan(0)
})

it("先领取最早未读参与的比较，仍维持每批三对上限", () => {
  const { tags, dedupe } = setup()
  for (let i = 0; i < 4; i++) {
    const title = `近期候选第${i}组同标题新闻`
    tags.enqueue([entry(`new-${i}-a`, { title }), entry(`new-${i}-b`, { title })], now)
  }
  dedupe.plan(now - 1000)
  for (let i = 0; i < 2; i++) {
    const title = `较早候选第${i}组同标题新闻`
    const publishedAt = "2026-11-04T00:00:00Z"
    tags.enqueue(
      [entry(`old-${i}-a`, { title, publishedAt }), entry(`old-${i}-b`, { title, publishedAt })],
      now,
    )
  }
  dedupe.plan(now)
  const pairs = dedupe.claim(now)
  expect(pairs).toHaveLength(3)
  expect(
    pairs.slice(0, 2).every((pair) => pair.items.every((item) => item.entry.id.startsWith("old-"))),
  ).toBe(true)
})

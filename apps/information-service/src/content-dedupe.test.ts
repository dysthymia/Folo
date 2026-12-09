import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

import type { ConditionSet } from "@follow/information-core"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ArticleRecordWrite } from "./article-records-journal"
import type { CodexJsonOptions } from "./codex"
import type { ContentDedupePair } from "./content-dedupe"
import { ContentDedupeStore, contentDedupeTitleKeySql } from "./content-dedupe"
import { contentDedupeEventEvidence, contentDedupeEvidence } from "./content-dedupe-evidence"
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
  for (const item of pair.items)
    item.material ??= {
      ...item.entry,
      content: "北望大学校务会以八票通过新校长任命，并公布九月一日履职。",
    }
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
    const records: ArticleRecordWrite[] = []
    Object.assign(store.contentDedupe, {
      articleRecord: (_owner: string, record: ArticleRecordWrite) => records.push(record),
    })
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
          request.surfaceReceipt?.({
            requestId: `fake-${prompts.length}`,
            startedAt: now,
            durationMs: 1,
            usage: null,
            rawResponse: JSON.stringify(result),
          })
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
    const collapsed = outcome === "corrected"
    if (collapsed) {
      expect(roles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "merged", itemId: short.id, relatedEntryIds: [long.id] }),
          expect.objectContaining({ kind: "keeper", itemId: long.id, relatedEntryIds: [short.id] }),
        ]),
      )
      const keeper = roles.find((role) => role.kind === "keeper")!
      expect(
        processingApi(
          store,
          "GET",
          `/processing/content-dedupe/entries/${keeper.inputSeq}/duplicates`,
          undefined,
        ),
      ).toMatchObject({ total: 1 })
    } else expect(roles).toEqual([])
    const expectedCalls = outcome === "different" ? 1 : 2
    expect(prompts).toHaveLength(expectedCalls)
    const rawCalls = records.filter((record) => record.callId)
    expect(rawCalls).toHaveLength(expectedCalls)
    expect(rawCalls.map((record) => record.rule)).toEqual(
      expectedCalls === 2 ? ["semantic-dedupe", "semantic-dedupe-review"] : ["semantic-dedupe"],
    )
    expect(
      rawCalls.every(
        (record) => record.refs.length === 2 && record.rawResponse?.includes("pairKey"),
      ),
    ).toBe(true)
    expect(records.at(-1)).toMatchObject({
      stage: "semantic_dedupe",
      parsed: { duplicate: collapsed },
      action: collapsed ? "已记录重复关系及代表原文" : "保留双方原文",
    })
    expect(records.some((record) => record.stage === "event")).toBe(false)
    expect(prompts[1]?.includes("前次结果的文章身份或引文归属冲突") ?? false).toBe(
      expectedCalls === 2,
    )
    expect(detail).toHaveBeenCalledTimes(2)
    await runContentDedupeWorker(options)
    expect(prompts).toHaveLength(expectedCalls)
  },
)

describe("标签驱动的独立去重", () => {
  it("角色轮询只在有效关系改变时返回列表，恢复、事务回滚和切换账号均立即生效", () => {
    const { tag, dedupe, db, changeOwner } = setup()
    tag(entry("a"))
    tag(entry("b"))
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    const empty = dedupe.roleUpdates("")
    tag(entry("independent"), ["独立主题"])
    expect(dedupe.roleUpdates(empty.version)).toEqual({ version: empty.version, unchanged: true })
    dedupe.finish(pair, positive(pair))
    const merged = dedupe.roleUpdates(empty.version)
    expect(merged.roles?.some((role) => role.kind === "merged")).toBe(true)
    const keeper = dedupe.roles().find((role) => role.kind === "keeper")!
    const group = dedupe.group(keeper.inputSeq, { offset: 0, limit: 20 })
    // 临时恢复不能污染回滚后的已确认版本；真正提交后立即通知原生时间线。
    db.exec("BEGIN")
    dedupe.restore(group.members[0]!.inputSeq!, group.fingerprint)
    expect(dedupe.roleUpdates(merged.version).roles?.some((role) => role.kind === "restored")).toBe(
      true,
    )
    db.exec("ROLLBACK")
    expect(dedupe.roleUpdates(merged.version)).toEqual({ version: merged.version, unchanged: true })
    dedupe.restore(group.members[0]!.inputSeq!, group.fingerprint)
    const restored = dedupe.roleUpdates(merged.version)
    expect(restored.roles?.some((role) => role.kind === "restored")).toBe(true)
    changeOwner("other")
    expect(dedupe.roleUpdates(restored.version).roles).toEqual([])
  })

  it("按 List 成员判断的角色在来源移出 List 后立即重新校验", () => {
    const store = new Store(":memory:")
    try {
      store.bindOwner("owner")
      enableContentDedupe(store)
      const scope: ConditionSet = {
        anyOf: [{ allOf: [{ field: "list_id", operator: "in", value: ["watch"] }] }],
      }
      const draft = store.automation.draft()
      const saved = store.automation.saveDraft(
        {
          ...draft.config,
          rules: draft.config.rules.map((rule) => ({
            ...rule,
            when: scope,
            actions: [{ type: "ai_dedupe", engine: "content", scope }],
          })),
        },
        draft.revision,
      )
      store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
      const membership = (ids: string[]) =>
        store.sourceSync.saveListMembership(
          "list/watch",
          { feedIds: ids, complete: true, ownerId: "owner" },
          new Date(now).toISOString(),
        )
      membership(["news"])
      const includedQueueVersion = store.contentAutomation.dedupeQueueVersion()
      const first = store.contentDedupe.roleUpdates("")
      const allowed = () =>
        store.contentAutomation.readingSnapshot().allowsPair("dedupe", entry("a"), entry("b"))
      expect(allowed()).toBe(true)
      membership([])
      expect(store.contentAutomation.dedupeQueueVersion()).not.toBe(includedQueueVersion)
      expect(store.contentDedupe.roleUpdates(first.version)).toHaveProperty("roles")
      expect(allowed()).toBe(false)
    } finally {
      store.close()
    }
  })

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

it("已读只作参考：优先保留最佳原文，不能把仍未读的代表反向折叠", () => {
  const { tag, dedupe } = setup()
  tag(entry("read", { read: true }))
  tag(entry("unread"))
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  for (const item of pair.items) item.material = { ...item.entry, content: "完整原文" }
  const read = pair.items.find((item) => item.entry.read)!
  const unread = pair.items.find((item) => !item.entry.read)!
  expect(contentDedupeReadingPolicy(pair, positive(pair, read, unread)).hideEntryId).toBe("unread")
  expect(contentDedupeReadingPolicy(pair, positive(pair, unread, read)).duplicate).toBe(false)
  expect(
    contentDedupeReadingPolicy(pair, {
      ...positive(pair, unread, read),
      verdict: "first_contains_second",
    }).duplicate,
  ).toBe(false)
})

it.each(["first_contains_second", "second_contains_first"] as const)(
  "只能沿已核实的包含方向持久化：%s",
  (verdict) => {
    const { tag, dedupe } = setup()
    tag(entry("a"))
    tag(entry("b"))
    dedupe.plan(now)
    const [pair] = dedupe.claim(now)
    const [keep, hide] =
      verdict === "first_contains_second" ? pair!.items : [...pair!.items].reverse()
    dedupe.finish(pair!, { ...positive(pair!, hide, keep), verdict })
    expect(dedupe.roles()).toEqual([])
  },
)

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

it("同标签不同内容比较发送完整正文，遵从推理设置和完整批次约束", async () => {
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
  expect(request.aiConfig.reasoningEffort).toBe("high")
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
  const records: ArticleRecordWrite[] = []
  Object.assign(store.contentDedupe, {
    articleRecord: (_owner: string, record: ArticleRecordWrite) => records.push(record),
  })
  for (const id of ["a", "b"]) {
    store.contentTags.enqueue([entry(id, { title: "OpenRouter 发布循环防护功能" })], now)
    store.contentTags.finish(store.contentTags.claim(now)[0]!, [
      { id: null, name: "OpenRouter循环防护" },
    ])
  }
  const reader = {
    detail: vi.fn(async (_source: unknown, value: SourceEntry) => ({
      ...value,
      content: "<p>OpenRouter 宣布在十二月发布循环防护功能，用户可以在设置页启用。</p>",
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
  expect(records).toMatchObject([
    { stage: "exact_dedupe", status: "completed", parsed: { duplicate: true } },
  ])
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
  expect(
    records.some((record) => record.status === "skipped" && record.reason?.includes("不足")),
  ).toBe(true)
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
        content: `<p>本次公布的企业信贷计划明确说明，获批项目对应的信贷金额为${same || value.id === "a" ? "1.5" : "15"}亿美元。</p>`,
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

it("diagnostic: unrelated content row must not regenerate queue with article-level rules", () => {
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  const draft = store.automation.draft()
  const scope: ConditionSet = {
    anyOf: [{ allOf: [{ field: "visible_length", operator: "gt", value: 1 }] }],
  }
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      rules: draft.config.rules.map((rule) => ({
        ...rule,
        when: scope,
        actions: [{ type: "ai_dedupe", engine: "content", scope }],
      })),
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  const db = (store as unknown as { db: DatabaseSync }).db
  const depth = () => Number(db.prepare("SELECT count(*) AS n FROM content_dedupe_queue").get()!.n)
  const current = Date.now()
  for (let i = 0; i < 40; i++) {
    store.contentTags.enqueue(
      [
        entry(`distinct-${i}`, {
          title: `completely unrelated fixture title ${i}`,
          publishedAt: new Date(current - 1000).toISOString(),
        }),
      ],
      current,
    )
  }
  for (let i = 0; i < 4; i++) store.contentDedupe.plan(current)
  expect(depth()).toBe(0)
  const roleVersion = store.contentAutomation.version()
  const queueVersion = store.contentAutomation.queueVersion()
  db.prepare("INSERT INTO entries VALUES(?,?,?)").run(
    "feed/news",
    "unrelated",
    JSON.stringify({ id: "unrelated", sourceKey: "feed/news" }),
  )
  expect(store.contentAutomation.version()).not.toBe(roleVersion)
  expect(store.contentAutomation.queueVersion()).toBe(queueVersion)
  store.contentDedupe.plan(current)
  expect(depth()).toBe(0)
})

it("diagnostic: real stored metadata changes enqueue only the affected indexed row; identical replacements do not", () => {
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  const draft = store.automation.draft()
  const scope: ConditionSet = {
    anyOf: [{ allOf: [{ field: "entry_author", operator: "eq", value: "new" }] }],
  }
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      rules: draft.config.rules.map((rule) => ({
        ...rule,
        when: scope,
        actions: [{ type: "ai_dedupe", engine: "content", scope }],
      })),
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  const db = (store as unknown as { db: DatabaseSync }).db
  const current = Date.now()
  const queue = () =>
    db
      .prepare("SELECT item_id FROM content_dedupe_queue ORDER BY item_id")
      .all()
      .map((r) => r.item_id)
  const items = Array.from({ length: 30 }, (_, i) =>
    entry(`metadata-${i}`, {
      title: `Independent distinct article ${i}`,
      publishedAt: new Date(current - 1000).toISOString(),
    }),
  )
  for (const e of items)
    db.prepare("INSERT INTO entries VALUES (?, ?, ?)").run(
      e.sourceKey,
      e.id,
      JSON.stringify({ ...e, author: "old" }),
    )
  store.contentTags.enqueue(items, current)
  for (let i = 0; i < 4; i++) store.contentDedupe.plan(current)
  expect(queue()).toEqual([])
  const e = items[0]!
  expect(store.contentAutomation.allows("dedupe", e)).toBe(false)
  db.prepare("INSERT OR REPLACE INTO entries VALUES (?, ?, ?)").run(
    e.sourceKey,
    e.id,
    JSON.stringify({ ...e, author: "old" }),
  )
  expect(queue()).toEqual([])
  db.prepare("INSERT OR REPLACE INTO entries VALUES (?, ?, ?)").run(
    e.sourceKey,
    e.id,
    JSON.stringify({ ...e, author: "new" }),
  )
  expect(queue()).toEqual([e.id])
  expect(store.contentAutomation.allows("dedupe", e)).toBe(true)
  store.contentDedupe.plan(current)
  expect(queue()).toEqual([])
})

it("分类去重迁移复用旧标记，来源主页变动保留既有队列和角色", () => {
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  store.replaceSources(
    [
      {
        key: "feed/news",
        kind: "feed",
        id: "news",
        title: "测试",
        view: 0,
        category: "Blockchain",
      },
    ],
    new Date().toISOString(),
  )
  const draft = store.automation.draft()
  const scope: ConditionSet = {
    anyOf: [
      {
        allOf: [{ field: "category_ref", operator: "eq", value: { view: 0, name: "Blockchain" } }],
      },
    ],
  }
  const other: ConditionSet = {
    anyOf: [{ allOf: [{ field: "visible_length", operator: "gt", value: 1 }] }],
  }
  const base = draft.config.rules[0]!
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      rules: [
        { ...base, when: scope, actions: [{ type: "ai_dedupe", engine: "content", scope }] },
        {
          ...base,
          id: "other",
          name: "Other",
          order: 1,
          when: other,
          actions: [
            {
              type: "ai_aggregate",
              engine: "content",
              scope: other,
              mode: "same_event",
              createPrompt: "Create",
              updatePrompt: "Update",
            },
          ],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  const db = (store as unknown as { db: DatabaseSync }).db
  const initial = store.contentDedupe.roleUpdates("")
  const version = store.contentAutomation.version()
  db.prepare("INSERT INTO entries VALUES(?,?,?)").run(
    "feed/news",
    "unrelated",
    JSON.stringify({ id: "unrelated", sourceKey: "feed/news" }),
  )
  expect(store.contentAutomation.version()).not.toBe(version)
  expect(store.contentDedupe.roleUpdates(initial.version)).toEqual({
    version: initial.version,
    unchanged: true,
  })
  const current = Date.now()
  const queue = () => Number(db.prepare("SELECT count(*) AS n FROM content_dedupe_queue").get()!.n)
  store.contentTags.enqueue(
    Array.from({ length: 30 }, (_, i) =>
      entry(`category-${i}`, {
        title: `Unique category news ${i}`,
        publishedAt: new Date(current - 1000).toISOString(),
      }),
    ),
    current,
  )
  for (let i = 0; i < 3; i++) store.contentDedupe.plan(current)
  expect(queue()).toBe(0)
  // Exact prior on-disk full-source marker migration must not requeue or discard pending work.
  const legacyFullVersion = store.contentAutomation.dedupeLegacyQueueVersion()!
  const projectedVersion = store.contentAutomation.dedupeQueueVersion()
  db.prepare("UPDATE content_dedupe_meta SET key=? WHERE key=?").run(
    `policy:owner:${legacyFullVersion}`,
    `policy:owner:${projectedVersion}`,
  )
  // Inspect only the migration, independently of ordinary plan consumption.
  db.prepare("INSERT INTO content_dedupe_queue VALUES(?,?,?,?)").run(
    "owner",
    "feed/news",
    "category-0",
    7,
  )
  ;(store.contentDedupe as unknown as { refreshPolicy(owner: string): void }).refreshPolicy("owner")
  expect(db.prepare("SELECT generation FROM content_dedupe_queue").all()).toEqual([
    { generation: 7 },
  ])
  store.contentDedupe.plan(current)
  expect(queue()).toBe(0)
  const rolesBefore = store.contentDedupe.roleUpdates("")
  store.replaceSources(
    [
      {
        key: "feed/news",
        kind: "feed",
        id: "news",
        title: "测试",
        view: 0,
        category: "Blockchain",
        siteUrl: "https://new.example.org",
      },
    ],
    new Date().toISOString(),
  )
  expect(store.contentAutomation.queueVersion()).not.toBe(legacyFullVersion)
  expect(store.contentAutomation.dedupeQueueVersion()).toBe(projectedVersion)
  expect(store.contentDedupe.roleUpdates(rolesBefore.version)).toEqual({
    version: rolesBefore.version,
    unchanged: true,
  })
  store.contentDedupe.plan(current)
  expect(queue()).toBe(0)
  // 模拟旧版本 marker：全局读修订不同，但同一规则配置摘要。
  const stableVersion = store.contentAutomation.dedupeQueueVersion()
  const marker = `policy:owner:${stableVersion}`
  db.prepare("UPDATE content_dedupe_meta SET key=? WHERE key=?").run(
    `policy:owner:${stableVersion}:obsolete-read-revision`,
    marker,
  )
  store.contentDedupe.plan(current)
  expect(queue()).toBe(0)
  expect(db.prepare("SELECT 1 FROM content_dedupe_meta WHERE key=?").get(marker)).toBeTruthy()
  // 配置摘要不一致必须真实重召回，不得因迁移跳过。
  db.prepare("UPDATE content_dedupe_meta SET key=? WHERE key=?").run(
    `policy:owner:${"f".repeat(64)}:old`,
    marker,
  )
  store.contentDedupe.plan(current)
  expect(queue()).toBe(6)
  store.replaceSources(
    [{ key: "feed/news", kind: "feed", id: "news", title: "测试", view: 0, category: "Other" }],
    new Date().toISOString(),
  )
  expect(store.contentDedupe.roleUpdates(initial.version)).toHaveProperty("roles")
})

it("仅当前全文锚定的同事件可跨标签召回，旧包含不投影也不回放", () => {
  const { db, tag, dedupe } = setup()
  for (const [id, state, version] of [
    ["a", "event", "a"],
    ["b", "event", "b"],
    ["broad", "none", "broad"],
    ["stale", "event", "old"],
  ] as const) {
    tag(entry(id, { title: `动态${id}` }), [`不同标签${id}`])
    db.prepare(
      "UPDATE content_tag_items SET payload=json_set(payload,'$.roundupMaterial.version',?) WHERE item_id=?",
    ).run(id, id)
    db.prepare(
      `INSERT INTO content_tag_roundup_profiles(owner_id,identity_key,fingerprint,topic_id,section,entity_labels,event_state,event_material_version)
      SELECT owner_id, identity_key, fingerprint, 'event-topic', NULL, '[]',?,? FROM content_tag_items WHERE item_id=?`,
    ).run(state, version, id)
  }
  const prepare = vi.spyOn(db, "prepare")
  expect(dedupe.plan(now)).toBe(1)
  const sql = prepare.mock.calls.find(([query]) =>
    query.includes("FROM content_tag_roundup_profiles origin"),
  )![0]
  prepare.mockRestore()
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all("owner", "unused", "fp", "v", "a", 0, "2000", "2100")
    .map((row) => row.detail)
    .join("\n")
  expect(plan).toContain("content_tag_roundup_topic (owner_id=? AND topic_id=?)")
  expect(plan).toContain(
    "content_tag_exact (owner_id=? AND identity_key=? AND fingerprint=? AND status=?)",
  )
  const [pair] = dedupe.claim(now)
  expect(pair!.items.map(({ entry }) => entry.id)).toEqual(["a", "b"])
  dedupe.finish(pair!, positive(pair!))
  expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(true)
  // 模拟没有判定策略字段的历史 decided 记录；不从旧 reason 文字猜测等价，也不回放。
  db.prepare("UPDATE content_dedupe_pairs SET comparison_policy=NULL WHERE pair_key=?").run(
    pair!.key,
  )
  expect(dedupe.roles()).toEqual([])
  expect(dedupe.claim(now)).toEqual([])
})

it("X 原帖须逐个核实引用，媒体规则结论及截断预览都不构成等价证据", () => {
  const { tag, dedupe } = setup()
  tag(entry("a"))
  tag(entry("b"))
  dedupe.plan(now)
  const item = dedupe.claim(now)[0]!.items[0]
  const original = {
    ...item.entry,
    url: "https://x.com/news/status/111",
    content: "星河项目宣布开放申请。",
  }
  for (const extra of [
    { content: "星河项目宣布开放申请…" },
    { content: `${original.content}<a href="https://x.com/news/status/120">原文</a>` },
    {
      content: `${
        original.content
      }<blockquote>公开名额十个。</blockquote><blockquote><a href="https://x.com/news/status/112">引用原帖</a></blockquote>`,
    },
    {
      content: `${original.content}<img src="chart.png">`,
      context: { images: "complete" as const },
    },
  ]) {
    item.material = { ...original, ...extra }
    expect(contentDedupeEventEvidence(item).contentComplete).toBe(false)
  }
  item.material = {
    ...original,
    content: `${original.content}<blockquote>公开名额十个。</blockquote>`,
  }
  expect(contentDedupeEventEvidence(item).contentComplete).toBe(true)
})

it.each([true, false])("只复用同一全文指纹的官方正文并保留引用，命中=%s", async (matches) => {
  vi.useFakeTimers().setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  const title = "星河项目宣布本次十二月开放申请"
  const content =
    "<p>星河项目宣布十二月开放申请，成功通过审核后获得十个名额。</p><blockquote>每个机构最多申请一次。</blockquote>"
  // 用可核对的名额变化验证缓存失效后仍会取得新正文并比较。
  const revised = "星河项目宣布十二月开放申请，本次名额由十个增至十五个。"
  for (const id of ["a", "b"]) {
    const official = {
      ...entry(id, { title }),
      updatedAt: new Date(now).toISOString(),
      mediaLength: 0,
      content,
    }
    const material = { ...official, content: !matches && id === "b" ? revised : content }
    // 先落盘官方缓存，再模拟列表带回新的正文签名。
    store.saveEntry(official)
    store.processingState.setMaterial(store.automation.current(official.sourceKey, id)!, "complete")
    store.contentTags.prefetchUnread([material], now)
  }
  const detail = vi.fn(async (_source: unknown, row: SourceEntry) => ({
    ...row,
    content: revised,
  }))
  const reader = { detail, hydrateLinkedMaterials: async (row: SourceEntry) => row }
  const evaluate = vi.fn(async () => ({
    evaluations: [],
    durationMs: 0,
    executed: true,
    model: "test",
    provider: "codex" as const,
    usage: null,
  }))
  const aiConfig = {
    read: async () => ({ model: "test", provider: "codex" }),
    execution: async () => undefined,
  }
  const result = await runContentDedupeWorker({
    store,
    reader: async () => reader as unknown as FoloReader,
    aiConfig: aiConfig as unknown as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
    runtimeDir: "/unused",
    signal: new AbortController().signal,
    evaluate,
  })
  expect(detail).toHaveBeenCalledTimes(matches ? 0 : 1)
  expect(result).toEqual({ processed: 1, modelPairs: matches ? 0 : 1 })
  expect(store.contentDedupe.roles().some((role) => role.kind === "merged")).toBe(matches)
})

it("两个独立事件种子下的同一篇完整原文仍可零模型折叠", async () => {
  vi.useFakeTimers().setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  const title = "甲交易所启用 BTC 储备"
  const content = `${title}，12 月 4 日启用的新账户公布独立托管规则。`
  for (const id of ["a", "b"]) {
    const body = { ...entry(id, { title }), mediaLength: 0, content }
    store.saveEntry(body)
    store.contentTags.prefetchUnread([body], now)
    const [job] = store.contentTags.claim(now)
    store.contentTags.finish(job!, [{ id: null, name: "BTC" }], {
      topic: title,
      section: null,
      people: [],
      organizations: ["甲交易所"],
      event: {
        subject: "甲交易所",
        action: "启用 BTC 储备",
        anchor: title,
        recurring: false,
        occurrence: null,
      },
    })
  }
  const seeds = store["db"]
    .prepare(
      "SELECT DISTINCT topic_id FROM content_tag_roundup_profiles WHERE event_state='event' AND topic_id IS NOT NULL",
    )
    .all()
  expect(seeds).toHaveLength(2)
  const reader = vi.fn()
  const evaluate = vi.fn()
  const result = await runContentDedupeWorker({
    store,
    reader,
    evaluate,
    aiConfig: {} as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
    runtimeDir: "/unused",
    signal: new AbortController().signal,
  })
  expect(result).toEqual({ processed: 1, modelPairs: 0 })
  expect(reader).not.toHaveBeenCalled()
  expect(evaluate).not.toHaveBeenCalled()
  expect(
    store.contentDedupe
      .roles()
      .map(({ kind }) => kind)
      .sort(),
  ).toEqual(["keeper", "merged"])
})

it("Folo 分隔线引用须有实际原话、签名和原帖链接，缺图、占位或截断保留待判", () => {
  const { tag, dedupe } = setup()
  tag(entry("a"))
  tag(entry("b"))
  dedupe.plan(now)
  const item = dedupe.claim(now)[0]!.items[0]
  const url = "https://x.com/cameron/status/2128694638877741058"
  const sourceLink = `<a href="${url}" target="_blank">${url}</a>`
  const excerpt =
    "Amazon CloudFront. The @Gemini team started looking into the lift and shift away from Cloudflare this morning."
  const evidence = (quote: string, additional: Partial<SourceEntry> = {}) => {
    item.material = {
      ...item.entry,
      url: "https://x.com/news/status/1234",
      content: `Gemini cloud update.<hr>${quote}`,
      ...additional,
    }
    return contentDedupeEventEvidence(item).contentComplete
  }
  const format = (body: string) =>
    `<div>Cameron Winklevoss:\u2002${body}<br><br>Link: ${sourceLink}</div>`
  expect(evidence(format(excerpt))).toBe(true)
  for (const incomplete of ["", "Quoted post", "CloudFront…", "[图片不可用]"])
    expect(evidence(format(incomplete))).toBe(false)
  expect(evidence(`<div>${sourceLink}</div>`)).toBe(false)
  expect(evidence(`<div>${excerpt}<br>Link: ${sourceLink}</div>`)).toBe(false)
  expect(evidence(format(excerpt), { imageCount: 1 })).toBe(false)
  const linked = {
    url,
    resolvedUrl: url,
    title: "Gemini",
    content: excerpt,
    status: "complete" as const,
    failure: null,
  }
  const raw = `<p>Gemini cloud update: ${sourceLink}</p>`
  expect(
    evidence("", { originalContent: raw, content: raw + excerpt, linkedMaterials: [linked] }),
  ).toBe(true)
  expect(
    evidence("", {
      originalContent: raw,
      content: raw + excerpt,
      linkedMaterials: [{ ...linked, resolvedUrl: "https://x.com/foo/status/111" }],
    }),
  ).toBe(false)
})

// 这两个 1×1 PNG 是本地生成的不同像素，不依赖网络或模型，也不模拟图像解码器。
const hasPhotoDecoder =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 2_000 }).status === 0
const testPng = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
]
function photoPost(id: number, count = 1): SourceEntry {
  const title = "星河项目公布首期申请细则"
  const text =
    "<p>星河项目发布首期开放申请的具体细则，同一机构本月限申请一次。</p><blockquote>每个机构须在月底前完成登记。</blockquote>"
  const photos = Array.from(
    { length: count },
    (_, i) => `<img src="https://pbs.twimg.com/media/p${id}-${i}.png">`,
  ).join("")
  return {
    ...entry(`post-${id}`, { title, url: `https://x.com/issuer/status/${id}` }),
    imageCount: count,
    mediaLength: count,
    content: text + photos,
  }
}
function setupPhotoWorker(posts: SourceEntry[]) {
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(now)
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  // 由官方未读页和正式规则自然触发同题候选，实际详情读取保留原帖身份及全部图片。
  store.contentTags.prefetchUnread(posts, now)
  const detail = vi.fn(async (_source: unknown, row: SourceEntry) =>
    posts.find((post) => post.id === row.id)!,
  )
  const reader = { detail, hydrateLinkedMaterials: async (row: SourceEntry) => row }
  const evaluate = vi.fn()
  const run = () =>
    runContentDedupeWorker({
      store,
      reader: async () => reader as unknown as FoloReader,
      evaluate,
      aiConfig: {} as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
      runtimeDir: "/unused",
      signal: new AbortController().signal,
    })
  return { store, detail, evaluate, run }
}
function photoResponse(color: number) {
  const bytes = Uint8Array.from(Buffer.from(testPng[color]!, "base64"))
  return new Response(bytes, {
    headers: { "content-type": "image/png", "content-length": String(bytes.byteLength) },
  })
}
it.each([
  "same",
  "different",
  "reordered",
  "mixed",
  "different-author",
  "short",
  "missing-quote",
  "oversize",
  "length-mismatch",
  "new-fact",
  "changed-during-fetch",
  "invalid",
] as const)("选择性图片字节核验：%s", async (scenario) => {
  const a = photoPost(101, scenario === "reordered" ? 2 : 1)
  const b = photoPost(102, scenario === "reordered" ? 2 : 1)
  if (scenario === "different-author") b.url = "https://x.com/another/status/102"
  if (scenario === "mixed")
    b.content += '<video src="https://video.twimg.com/ext_tw_video/test.mp4"></video>'
  if (scenario === "short") b.content = b.content!.replace(/<p>.*?<\/p>/u, "<p>仅为摘要…</p>")
  if (scenario === "new-fact") b.content += "<p>主办方追加五个名额。</p>"
  if (scenario === "missing-quote")
    b.content += '<blockquote><a href="https://x.com/test/status/998">查看原帖</a></blockquote>'
  const { store, detail, run, evaluate } = setupPhotoWorker([a, b])
  const download = vi.fn(async (url: string) => {
    if (scenario === "changed-during-fetch") {
      const changed = { ...b, content: `${b.content}<p>主办方追加五个名额。</p>` }
      store.contentTags.prefetchUnread([changed], now)
    }
    if (scenario === "length-mismatch")
      return new Response(new Uint8Array(2), {
        headers: { "content-type": "image/png", "content-length": "3" },
      })
    if (scenario === "oversize")
      return new Response(new Uint8Array(1), {
        headers: { "content-type": "image/png", "content-length": String(1024 * 1024 + 1) },
      })
    if (scenario === "invalid")
      return new Response(new Uint8Array(2), {
        headers: { "content-type": "image/png", "content-length": "2" },
      })
    const redFirst = scenario === "reordered" && (url.includes("p101-1") || url.includes("p102-0"))
    return photoResponse(Number(redFirst || (scenario === "different" && url.includes("p102-"))))
  })
  vi.stubGlobal("fetch", download)
  try {
    await run()
    expect(detail).toHaveBeenCalledTimes(2)
    expect(evaluate).not.toHaveBeenCalled()
    expect(store.contentDedupe.roles().some(({ kind }) => kind === "merged")).toBe(
      scenario === "same" && hasPhotoDecoder,
    )
    const expected = {
      same: hasPhotoDecoder ? 2 : 1,
      different: hasPhotoDecoder ? 2 : 1,
      reordered: hasPhotoDecoder ? 4 : 1,
      mixed: 0,
      "different-author": 0,
      short: 0,
      "missing-quote": 0,
      oversize: 1,
      "length-mismatch": 1,
      "new-fact": 0,
      "changed-during-fetch": 1,
      invalid: 1,
    }
    expect(download).toHaveBeenCalledTimes(expected[scenario])
    for (const [url] of download.mock.calls)
      expect(url).toMatch(/^https:\/\/pbs\.twimg\.com\/media\/p\d+-\d\?format=png&name=orig$/u)
    await run()
    expect(download).toHaveBeenCalledTimes(expected[scenario])
  } finally {
    vi.unstubAllGlobals()
  }
})
it.skipIf(!hasPhotoDecoder)(
  "同版图片证明跨候选复用，每批最多下载四幅，换版只重新核实该帖",
  async () => {
    const posts = [photoPost(101, 2), photoPost(102, 2), photoPost(103, 2)]
    const { store, evaluate, run } = setupPhotoWorker(posts)
    const download = vi.fn(async (url: string) => photoResponse(Number(url.includes("-1?"))))
    vi.stubGlobal("fetch", download)
    try {
      await run()
      expect(download).toHaveBeenCalledTimes(4)
      await run()
      expect(download).toHaveBeenCalledTimes(6)
      expect(store.contentDedupe.roles().filter(({ kind }) => kind === "merged")).toHaveLength(2)
      // 同一 itemId 取得新原帖资料：改动原图地址后重新核验，另外两篇仍复用当前证明。
      const changed = posts[2]!
      changed.content = changed.content!.replaceAll("p103-", "p203-")
      store.contentTags.prefetchUnread([changed], now)
      await run()
      expect(download).toHaveBeenCalledTimes(8)
      expect(evaluate).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)

// 覆盖比较发出后的真实读态变化。直接检查落库的决定，防止 UI 过滤暂时掩盖错误的折叠。
it.each([true, null] as const)("模型返回前拟隐藏原文的读态变为 %s，保留两方及原方向", (read) => {
  const { tag, tags, dedupe, db } = setup()
  const a = entry("81001"),
    b = entry("81002")
  tag(a)
  tag(b)
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  const hide = pair.items[1],
    keep = pair.items[0]
  const result = positive(pair, keep, hide)
  if (read === true)
    tags.originalReads.transaction(() =>
      tags.originalReads.apply("owner", false, [{ id: hide.entry.id, read: true }], 9, now + 1),
    )
  else tags.enqueue([{ ...hide.entry, read }], now)
  dedupe.finish(pair, result)
  expect(
    db.prepare("SELECT duplicate,hide_seq,keep_seq FROM content_dedupe_pairs").get(),
  ).toMatchObject({ duplicate: 0, hide_seq: null, keep_seq: null })
  expect(dedupe.roles()).toEqual([])
})

it.each([
  ["同一篇完整正文。谢谢分享。", 0],
  ["感谢分享！".repeat(9), 0],
  ["Thank you!", 0],
  ["今天的心情就和天气一样好。", 0],
  ["统计局公布就业岗位减少6000个。", 1],
] as const)("普通短文比较及重复入队的调用次数：%s", async (body, expected) => {
  const store = new Store(":memory:")
  connections.push(store)
  store.bindOwner("owner")
  enableContentDedupe(store)
  const publishedAt = new Date(Date.now() - 1000).toISOString()
  const articles = ["short-a", "short-b"].map((id) => ({
    ...entry(id),
    read: false,
    title: "两家来源都使用的相同标题",
    publishedAt,
    content: body,
  }))
  for (const e of articles) store.saveEntry(e)
  store.contentTags.enqueue(articles)
  const evaluate = vi.fn<NonNullable<Parameters<typeof runContentDedupeWorker>[0]["evaluate"]>>(
    async ({ candidates }) => ({
      evaluations: candidates.map((c) => ({
        pairKey: c.pairKey,
        status: "decided" as const,
        duplicate: true,
        confidence: 0.99,
        verdict: "equivalent" as const,
        keepEntryId: c.keepEntryId,
        hideEntryId: c.testEntryId,
        reason: "核对了同一组就业数据",
      })),
      model: "offline",
      provider: "codex",
      usage: null,
      durationMs: 1,
      executed: true,
    }),
  )
  const reader = async () =>
    ({
      detail: async (_source: unknown, e: SourceEntry) => articles.find((a) => a.id === e.id),
      hydrateLinkedMaterials: async (e: SourceEntry) => e,
    }) as unknown as FoloReader
  const options = {
    store,
    reader,
    aiConfig: {
      read: async () => ({ provider: "codex", model: "offline", reasoningEffort: "low" }),
      execution: async () => undefined,
    } as unknown as Parameters<typeof runContentDedupeWorker>[0]["aiConfig"],
    runtimeDir: "",
    signal: new AbortController().signal,
    evaluate,
  }
  await runContentDedupeWorker(options)
  expect(evaluate).toHaveBeenCalledTimes(expected)
  expect(store.contentDedupe.roles().some((r) => r.kind === "merged")).toBe(expected === 1)
  store.contentTags.enqueue(articles)
  await runContentDedupeWorker(options)
  expect(evaluate).toHaveBeenCalledTimes(expected)
})

it("即使比较器返回等价，通用短句也不能落成重复关系", () => {
  const { tag, dedupe } = setup()
  tag(entry("a"))
  tag(entry("b"))
  dedupe.plan(now)
  const pair = dedupe.claim(now)[0]!
  for (const item of pair.items) item.material = { ...item.entry, content: "同一篇完整正文" }
  dedupe.finish(pair, positive(pair))
  expect(dedupe.roles()).toEqual([])
})

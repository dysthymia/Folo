import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import type { AutomationRule, Condition, ConditionSet } from "@follow/information-core"
import { join } from "pathe"
import { afterEach, describe, expect, it } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ContentGroupOperation } from "./content-automation-policy"
import { runContentDedupeWorker } from "./content-dedupe-worker"
import type { ContentTagEntry } from "./content-tags"
import type { Source } from "./folo"
import { Store } from "./store"

const owner = "content-policy-owner"
const resources: Array<() => void> = []
const conditions = (...allOf: Condition[]): ConditionSet => ({ anyOf: [{ allOf }] })
const sourceScope = (...value: string[]) =>
  conditions({ field: "source_id", operator: "in", value })
const source = (id: string, category = "原分类"): Source => ({
  key: `feed/${id}`,
  kind: "feed",
  id,
  title: `来源 ${id}`,
  view: 0,
  category,
})
const entry = (id: string, sourceKey = `feed/${id}`): ContentTagEntry => ({
  id,
  sourceKey,
  title: `事实材料 ${id}`,
  url: `https://example.com/${id}`,
  publishedAt: "2026-11-17T00:00:00Z",
  read: false,
  content: "完整事实正文",
  description: null,
})
const rule = (
  id: string,
  when: ConditionSet,
  actions: AutomationRule["actions"],
): AutomationRule => ({
  id,
  ownerId: owner,
  name: id,
  enabled: true,
  order: 0,
  version: 1,
  executionLocation: "processing_service",
  when,
  actions,
})
const groupAction = (
  operation: ContentGroupOperation,
  scope: ConditionSet,
): AutomationRule["actions"][number] =>
  operation === "dedupe"
    ? { type: "ai_dedupe", engine: "content", scope }
    : {
        type: "ai_aggregate",
        engine: "content",
        scope,
        mode: "same_event",
        createPrompt: "整合原文事实",
        updatePrompt: "补充新事实",
      }
const classify: AutomationRule["actions"][number] = {
  type: "ai_classify",
  engine: "content",
  tagIds: ["topic:ai"],
}

function setup() {
  // 每个用例独享真实临时数据库；通过第二个连接插入元数据，不访问 Store 私有字段。
  const directory = mkdtempSync(join(tmpdir(), "folo-content-policy-"))
  const path = join(directory, "store.sqlite")
  const store = new Store(path)
  const fixtures = new DatabaseSync(path)
  resources.push(() => {
    fixtures.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  store.bindOwner(owner)
  const sources = [source("a"), source("b"), source("c"), source("d")]
  store.replaceSources(sources, "2026-11-17T00:00:00Z")
  const setEnabled = (enabled: boolean) =>
    store.schedule.save(
      {
        sourceKeys: [],
        scope: { mode: "rules" },
        historySince: "2020-01-01T00:00:00Z",
        timeZone: "UTC",
        enabled,
      },
      store.schedule.snapshot().revision,
    )
  setEnabled(true)
  const saveDraft = (rules: AutomationRule[]) => {
    const current = store.automation.draft()
    return store.automation.saveDraft(
      {
        ...current.config,
        formatVersion: 5,
        rules: rules.map((item, order) => ({ ...item, order })),
      },
      current.revision,
    )
  }
  const publish = (rules: AutomationRule[]) => {
    const saved = saveDraft(rules)
    store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  }
  return { store, fixtures, sources, publish, saveDraft, setEnabled }
}
afterEach(() =>
  resources
    .splice(0)
    .reverse()
    .forEach((close) => close()),
)

describe("已发布内容规则的真实 Store 授权", () => {
  it.each(["dedupe", "stories"] as const)(
    "%s 的触发when与候选scope独立，候选不能反向取得触发或隐藏权限",
    (operation) => {
      const { store, publish } = setup()
      publish([
        rule("one", sourceScope("feed/a"), [
          groupAction(operation, sourceScope("feed/b", "feed/c")),
        ]),
      ])
      const a = entry("a"),
        b = entry("b"),
        c = entry("c")
      expect(store.contentAutomation.allows(operation, a)).toBe(true)
      expect(store.contentAutomation.allows(operation, b)).toBe(false)
      expect(store.contentAutomation.allowsPair(operation, a, b)).toBe(true)
      expect(store.contentAutomation.allowsGroup(operation, [a, b, c])).toBe(true)
      expect(store.contentAutomation.allowsPair(operation, b, c)).toBe(false)
      expect(store.contentAutomation.allowsPair(operation, a, entry("d"))).toBe(false)
      expect(store.contentAutomation.canHide(operation, a, [a, b])).toBe(true)
      expect(store.contentAutomation.canHide(operation, b, [a, b])).toBe(false)
      expect(store.contentAutomation.allowsGroup(operation, [a])).toBe(false)
    },
  )

  it.each(["dedupe", "stories"] as const)("%s 不拼接不同规则的候选授权", (operation) => {
    const { store, publish } = setup()
    publish([
      rule("ab", sourceScope("feed/a"), [groupAction(operation, sourceScope("feed/b"))]),
      rule("cd", sourceScope("feed/c"), [groupAction(operation, sourceScope("feed/d"))]),
    ])
    expect(store.contentAutomation.allowsPair(operation, entry("a"), entry("b"))).toBe(true)
    expect(store.contentAutomation.allowsPair(operation, entry("c"), entry("d"))).toBe(true)
    expect(store.contentAutomation.allowsPair(operation, entry("a"), entry("d"))).toBe(false)
    expect(
      store.contentAutomation.allowsGroup(operation, [
        entry("a"),
        entry("b"),
        entry("c"),
        entry("d"),
      ]),
    ).toBe(false)
    expect(store.contentAutomation.allowsPublishedGroup(operation, [entry("a"), entry("d")])).toBe(
      false,
    )
  })

  it("只有已发布且显式content的动作生效，未发布草稿不扩大也不撤销授权", () => {
    const { store, publish, saveDraft } = setup()
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(false)
    saveDraft([rule("tags", sourceScope("feed/a"), [classify])])
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(false)
    publish([rule("tags", sourceScope("feed/a"), [classify])])
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(true)
    saveDraft([rule("tags", sourceScope("feed/b"), [classify])])
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(true)
    expect(store.contentAutomation.allows("tags", entry("b"))).toBe(false)
    publish([rule("legacy", { all: true }, [{ type: "ai_classify", tagIds: ["topic:ai"] }])])
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(false)
  })

  it("unknown元数据和未登记来源不通过，同一条目的元数据更新立即重算", () => {
    const { store, fixtures, publish } = setup()
    publish([
      rule("language", conditions({ field: "language", operator: "eq", value: "zh-CN" }), [
        classify,
      ]),
    ])
    const a = entry("a")
    expect(store.contentAutomation.allows("tags", a)).toBe(false)
    fixtures
      .prepare("INSERT INTO entries(source_key,id,body) VALUES(?,?,?)")
      .run(a.sourceKey, a.id, JSON.stringify({ ...a, language: "zh-CN" }))
    expect(store.contentAutomation.allows("tags", a)).toBe(true)
    fixtures
      .prepare("UPDATE entries SET body=? WHERE source_key=? AND id=?")
      .run(JSON.stringify({ ...a, language: null }), a.sourceKey, a.id)
    expect(store.contentAutomation.allows("tags", a)).toBe(false)
    expect(store.contentAutomation.allows("tags", entry("unknown", "feed/unknown"))).toBe(false)
  })

  it("总暂停即时禁止执行与隐藏，但历史展示忽略总暂停且继续尊重规则停用", () => {
    const { store, publish, setEnabled } = setup()
    const configured = rule("dedupe", sourceScope("feed/a"), [
      groupAction("dedupe", sourceScope("feed/b")),
    ])
    publish([configured])
    const group = [entry("a"), entry("b")]
    expect(store.contentAutomation.allowsPair("dedupe", group[0]!, group[1]!)).toBe(true)
    setEnabled(false)
    expect(store.contentAutomation.allows("dedupe", group[0]!)).toBe(false)
    expect(store.contentAutomation.allowsGroup("dedupe", group)).toBe(false)
    expect(store.contentAutomation.canHide("dedupe", group[0]!, group)).toBe(false)
    expect(store.contentAutomation.allowsPublishedGroup("dedupe", group)).toBe(true)
    setEnabled(true)
    expect(store.contentAutomation.allowsGroup("dedupe", group)).toBe(true)
    publish([{ ...configured, enabled: false }])
    expect(store.contentAutomation.allowsGroup("dedupe", group)).toBe(false)
    expect(store.contentAutomation.allowsPublishedGroup("dedupe", group)).toBe(false)
  })

  it("来源分类移动立即撤销既有触发授权，候选scope也使用当前分类", () => {
    const { store, sources, publish } = setup()
    const category = conditions({
      field: "category_ref",
      operator: "eq",
      value: { view: 0, name: "原分类" },
    })
    publish([rule("stories", category, [groupAction("stories", category)])])
    const a = entry("a"),
      b = entry("b")
    expect(store.contentAutomation.allowsGroup("stories", [a, b])).toBe(true)
    store.replaceSources(
      sources.map((item) => ({ ...item, category: "新分类" })),
      "2026-11-17T01:00:00Z",
    )
    expect(store.contentAutomation.allows("stories", a)).toBe(false)
    expect(store.contentAutomation.allowsPublishedGroup("stories", [a, b])).toBe(false)
  })

  it("订阅隐藏后，直接加载的文章与已有去重和综述候选均被排除", () => {
    const { store, sources, publish } = setup()
    const pair = [entry("a"), entry("b")]
    publish([
      rule("tags", sourceScope("feed/a", "feed/b"), [classify]),
      rule("dedupe", sourceScope("feed/a"), [groupAction("dedupe", sourceScope("feed/b"))]),
      rule("story", sourceScope("feed/a"), [groupAction("stories", sourceScope("feed/b"))]),
    ])
    expect(store.contentAutomation.allowsGroup("stories", pair)).toBe(true)
    expect(store.contentAutomation.allowsGroup("dedupe", pair)).toBe(true)
    store.replaceSources(sources.map((item) => ({ ...item, hideFromTimeline: item.id === "b" })))
    // 页面可直接打开隐藏订阅，提交文章时仍由后台校验。
    expect(store.contentAutomation.allowsTagging(pair[1]!)).toBe(false)
    expect(store.contentTags.enqueue([pair[1]!])[0]).toMatchObject({ status: "excluded" })
    for (const operation of ["dedupe", "stories"] as const) {
      expect(store.contentAutomation.allowsGroup(operation, pair)).toBe(false)
      expect(store.contentAutomation.allowsPublishedGroup(operation, pair)).toBe(false)
    }
    expect(store.contentAutomation.allowsTagging(pair[0]!)).toBe(true)
    store.replaceSources(sources)
    expect(store.contentAutomation.allowsGroup("stories", pair)).toBe(true)
  })

  it("公开标签范围可以窄于综述，授权候选只供内部标签准备而不展示", () => {
    const { store, publish } = setup()
    publish([
      rule("tags", sourceScope("feed/a"), [classify]),
      rule("stories", sourceScope("feed/b"), [groupAction("stories", sourceScope("feed/c"))]),
    ])
    expect(store.contentAutomation.allows("tags", entry("a"))).toBe(true)
    expect(store.contentAutomation.allows("tags", entry("b"))).toBe(false)
    expect(store.contentAutomation.allows("tags", entry("c"))).toBe(false)
    expect(store.contentAutomation.allowsTagging(entry("b"))).toBe(true)
    expect(store.contentAutomation.allowsTagging(entry("c"))).toBe(true)
    expect(store.contentAutomation.allowsTagging(entry("d"))).toBe(false)
    expect(store.contentAutomation.allowsPair("stories", entry("b"), entry("c"))).toBe(true)
  })
})

it("候选范围依赖站点网址时，仍会重新判断去重范围", () => {
  const { store, sources, publish } = setup()
  const scope = conditions({ field: "site_url", operator: "eq", value: "https://new.example.org" })
  publish([rule("site-scope", { all: true }, [groupAction("dedupe", scope)])])
  const before = store.contentAutomation.dedupeQueueVersion()
  const a = entry("a"),
    b = entry("b")
  expect(store.contentAutomation.allowsPair("dedupe", a, b)).toBe(false)
  store.replaceSources(
    sources.map((source) =>
      source.key === "feed/b" ? { ...source, siteUrl: "https://new.example.org" } : source,
    ),
    new Date().toISOString(),
  )
  expect(store.contentAutomation.dedupeQueueVersion()).not.toBe(before)
  expect(store.contentAutomation.dedupeLegacyQueueVersion()).toBeUndefined()
  expect(store.contentAutomation.allowsPair("dedupe", a, b)).toBe(true)
})

it("后台去重保留既有队列，来源网址变更不会重排仅按分类处理的文章", async () => {
  const { store, fixtures, sources, publish } = setup()
  const scope = conditions({
    field: "category_ref",
    operator: "eq",
    value: { view: 0, name: "原分类" },
  })
  publish([rule("category-dedupe", scope, [groupAction("dedupe", scope)])])
  const current = new Date().toISOString()
  const items = Array.from({ length: 30 }, (_, i) => ({
    ...entry(String(i), "feed/a"),
    title: `唯一的示例文章编号 ${i}`,
    publishedAt: current,
  }))
  store.contentTags.enqueue(items, Date.now())
  const runWorker = () =>
    runContentDedupeWorker({
      store,
      aiConfig: new AIConfigStore(""),
      reader: async () => {
        throw new Error("此用例不应读取官方正文")
      },
      runtimeDir: "",
      signal: new AbortController().signal,
      canStart: () => false,
    })
  const queue = () => fixtures.prepare("SELECT item_id, generation FROM content_dedupe_queue").all()
  const reads = () =>
    fixtures.prepare("SELECT item_id, read_state FROM content_tag_items ORDER BY item_id").all()
  const originalReadStates = reads()
  await runWorker()
  await runWorker()
  expect(queue()).toEqual([])

  const previousVersion = store.contentAutomation.queueVersion()
  const version = store.contentAutomation.dedupeQueueVersion()
  fixtures
    .prepare("UPDATE content_dedupe_meta SET key = ? WHERE key = ?")
    .run(
      `policy:${owner}:${store.contentAutomation.previousDedupeQueueVersion()}`,
      `policy:${owner}:${version}`,
    )
  const insert = fixtures.prepare("INSERT INTO content_dedupe_queue VALUES (?,?,?,7)")
  for (const item of items.slice(0, 25)) insert.run(owner, item.sourceKey, item.id)
  // 用正常 worker 领取 24 条，未领取的一条仍保有原代次。
  await runWorker()
  expect(queue()).toEqual([{ item_id: items[24]!.id, generation: 7 }])
  await runWorker()
  expect(queue()).toEqual([])

  // 保存名称和额外标签不改变去重资格。旧文章上的失败及已有比较不重新入队。
  const activeBefore = store.automation.effective().config!.rules[0]!
  publish([
    { ...activeBefore, name: "重命名并加标签", actions: [...activeBefore.actions, classify] },
  ])
  expect(store.contentAutomation.dedupeQueueVersion()).toBe(version)
  await runWorker()
  expect(queue()).toEqual([])

  const initialRoles = store.contentDedupe.roleUpdates("")
  const movedWebsite = sources.map((s) =>
    s.key === "feed/a" ? { ...s, siteUrl: "https://new.example.org" } : s,
  )
  store.replaceSources(movedWebsite, current)
  expect(store.contentAutomation.queueVersion()).not.toBe(previousVersion)
  expect(store.contentAutomation.dedupeQueueVersion()).toBe(version)
  await runWorker()
  expect(queue()).toEqual([])
  expect(store.contentDedupe.roleUpdates(initialRoles.version)).toEqual({
    version: initialRoles.version,
    unchanged: true,
  })

  store.replaceSources(
    movedWebsite.map((s) => (s.key === "feed/a" ? { ...s, category: "新分类" } : s)),
    current,
  )
  expect(store.contentAutomation.dedupeQueueVersion()).not.toBe(version)
  await runWorker()
  expect(queue()).toHaveLength(6)
  expect(reads()).toEqual(originalReadStates)
  expect(store.automation.effective().config?.rules.map((r) => r.id)).toEqual(["category-dedupe"])
})

import type { RuleSet, TagAssessment } from "@follow/information-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useCollectionStore } from "../collection/store"
import { useEntryStore } from "../entry/store"
import type { EntryModel } from "../entry/types"
import { useSubscriptionStore } from "../subscription/store"
import type { SubscriptionModel } from "../subscription/types"
import {
  getLocalActionSilenceEntryIds,
  getPublishedLocalActionResult,
  isEntryBlockedByLocalActions,
} from "./local-match"
import { useLocalActionStore } from "./local-store"
import * as publishedLocalFilters from "./published-local-filters"
import {
  clearPublishedLocalFilters,
  evaluatePublishedLocalFilters,
  hydratePublishedLocalFilters,
  setPublishedLocalFilters,
  usePublishedLocalFilterStore,
} from "./published-local-filters"

const config = (mode: "block" | "silence" | "dim" = "block"): RuleSet => ({
  formatVersion: 4,
  ownerId: "owner",
  global: { markdown: "", version: 1 },
  rules: [
    {
      id: "canonical-rule",
      ownerId: "owner",
      name: "共享本地规则",
      enabled: true,
      order: 0,
      version: 1,
      executionLocation: "processing_service",
      when: { all: true },
      actions: [{ type: "local_filter", mode }],
    },
  ],
})

describe("published local filter mirror", () => {
  const cache = new Map<string, string>()
  const storage = {
    getItem: (key: string) => cache.get(key),
    setItem: vi.fn((key: string, value: string) => {
      cache.set(key, value)
    }),
  }
  beforeEach(() => {
    cache.clear()
    storage.setItem.mockClear()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: storage },
    })
    clearPublishedLocalFilters()
    useLocalActionStore.setState({ ownerKey: "owner", isHydrated: true, rules: [] })
    useCollectionStore.setState({ collections: {} })
    useEntryStore.setState({
      data: {
        entry: {
          id: "entry",
          guid: "entry",
          feedId: "1",
          title: "AI",
          read: false,
          insertedAt: new Date(),
          publishedAt: new Date(),
        } as EntryModel,
      },
    })
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window")
  })

  it("离线刷新从账号缓存恢复，退出只清内存，损坏或跨账号缓存不会执行", () => {
    setPublishedLocalFilters({ ownerId: "owner", ruleSet: config() })
    clearPublishedLocalFilters()
    expect(isEntryBlockedByLocalActions("entry")).toBe(false)
    expect(hydratePublishedLocalFilters("owner")).toBe(true)
    expect(isEntryBlockedByLocalActions("entry")).toBe(true)
    cache.set(
      "follow:published-local-filters:v1:other",
      cache.get("follow:published-local-filters:v1:owner")!,
    )
    expect(hydratePublishedLocalFilters("other")).toBe(false)
    expect(usePublishedLocalFilterStore.getState().snapshot).toBeNull()
    cache.set("follow:published-local-filters:v1:owner", '{"ownerId":"owner","ruleSet":{}}')
    expect(hydratePublishedLocalFilters("owner")).toBe(false)
  })

  it("持久化失败时向上传递错误，内存仍为最后成功发布的镜像", () => {
    setPublishedLocalFilters({ ownerId: "owner", ruleSet: config() })
    storage.setItem.mockImplementationOnce(() => {
      throw new Error("quota")
    })
    const next = config("silence")
    expect(() => setPublishedLocalFilters({ ownerId: "owner", ruleSet: next })).toThrow("quota")
    expect(isEntryBlockedByLocalActions("entry")).toBe(true)
  })

  it("规则轮询复用同一快照，离线副本缺失时修复，来源标签变化时重新发布", () => {
    const snapshot = { ownerId: "owner", ruleSet: config(), sourceTags: [] }
    setPublishedLocalFilters(snapshot)
    const initial = usePublishedLocalFilterStore.getState()
    setPublishedLocalFilters(structuredClone(snapshot))
    expect(usePublishedLocalFilterStore.getState()).toBe(initial)
    expect(storage.setItem).toHaveBeenCalledTimes(1)

    cache.clear()
    setPublishedLocalFilters(snapshot)
    expect(usePublishedLocalFilterStore.getState()).toBe(initial)
    expect(storage.setItem).toHaveBeenCalledTimes(2)

    setPublishedLocalFilters({ ...snapshot, sourceTags: [{ sourceKey: "feed/1", tagIds: ["t"] }] })
    expect(usePublishedLocalFilterStore.getState().revision).toBe(initial.revision + 1)
  })

  it("X 专用动作只匹配完整的 X 材料，混合规则仍独立执行普通动作", () => {
    const ruleSet = config("dim")
    const rule = ruleSet.rules[0]!
    rule.actions = [{ type: "local_filter", mode: "dim", reviewMedia: "x_post" }]
    rule.when = {
      anyOf: [{ allOf: [{ field: "entry_content", operator: "contains", value: "命中" }] }],
    }
    const original = {
      contextId: "entry",
      source_id: "feed/1",
      get entry_content(): string {
        throw new Error("unused original")
      },
    }
    expect(evaluatePublishedLocalFilters(ruleSet, original).matchedRuleIds).toEqual([])
    const xText = { contextId: "entry", source_id: "feed/1", entry_content: "命中" }
    expect(evaluatePublishedLocalFilters(ruleSet, original, xText)).toMatchObject({
      dimmed: true,
      blocked: false,
    })

    rule.actions.push({ type: "local_filter", mode: "block" })
    expect(evaluatePublishedLocalFilters(ruleSet, xText)).toMatchObject({
      blocked: true,
      dimmed: false,
    })
    expect(
      evaluatePublishedLocalFilters(ruleSet, { ...xText, entry_content: "普通内容" }, xText),
    ).toMatchObject({ blocked: false, dimmed: true })
  })

  it("发布后直接接入既有屏蔽和标记已读链路，block 优先于 silence", () => {
    const ruleSet = config("silence")
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getLocalActionSilenceEntryIds(["entry"])).toEqual(["entry"])
    expect(isEntryBlockedByLocalActions("entry")).toBe(false)
    ruleSet.rules[0]!.actions.push({ type: "local_filter", mode: "block" })
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(isEntryBlockedByLocalActions("entry")).toBe(true)
    expect(getLocalActionSilenceEntryIds(["entry"])).toEqual([])
  })

  // 虚化仅改变显示，发布、离线恢复和停用均沿用同一份规则快照。
  it("虚化可保存并离线恢复，不隐藏条目也不自动标记已读，停用后恢复显示", () => {
    const ruleSet = config("dim")
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getPublishedLocalActionResult("entry")).toMatchObject({
      dimmed: true,
      blocked: false,
      silenced: false,
    })
    expect(getLocalActionSilenceEntryIds(["entry"])).toEqual([])
    expect(useEntryStore.getState().data.entry!.read).toBe(false)
    clearPublishedLocalFilters()
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(false)
    expect(hydratePublishedLocalFilters("owner")).toBe(true)
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(true)
    ruleSet.rules[0]!.enabled = false
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(false)
    ruleSet.rules[0]!.enabled = true
    ruleSet.rules[0]!.actions = [{ type: "display", language: "zh-CN" }]
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(false)
  })

  it("虚化按条件匹配，未知元数据和切换账号不执行，组合动作保持各自效果", () => {
    const ruleSet = config("dim")
    ruleSet.rules[0]!.when = {
      anyOf: [{ allOf: [{ field: "entry_title", operator: "contains", value: "AI" }] }],
    }
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(true)
    for (const entry_title of ["其他内容", null])
      expect(
        evaluatePublishedLocalFilters(ruleSet, {
          source_id: "feed/1",
          contextId: "entry",
          entry_title,
        }).dimmed,
      ).toBe(false)
    useLocalActionStore.setState({ ownerKey: "other" })
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(false)
    useLocalActionStore.setState({ ownerKey: "owner" })
    ruleSet.rules[0]!.actions.push({ type: "local_filter", mode: "silence" })
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(getPublishedLocalActionResult("entry")).toMatchObject({ dimmed: true, silenced: true })
  })

  // 使用截图中的实际置信度，确保显示标签不会绕过规则阈值。
  it("虚化读取 AI 标签判断，高置信命中，低置信、缺失和陈旧定义保持正常显示", () => {
    const ruleSet = config("dim")
    ruleSet.formatVersion = 5
    ruleSet.rules[0]!.when = {
      anyOf: [
        {
          allOf: [
            {
              field: "entry_tag",
              operator: "contains_any",
              value: ["form:pure_entertainment", "signal:social_chatter"],
              minConfidence: 0.8,
            },
          ],
        },
      ],
    }
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    const assessment: TagAssessment = {
      tagId: "form:pure_entertainment",
      definitionVersion: 1,
      state: "present",
      confidence: 0.96,
      reason: "主要用于调侃",
      evidenceIds: ["body"],
    }
    expect(getPublishedLocalActionResult("entry").dimmed).toBe(false)
    expect(getPublishedLocalActionResult("entry", [assessment]).dimmed).toBe(true)
    for (const tags of [
      [],
      [{ ...assessment, tagId: "signal:social_chatter" as const, confidence: 0.78 }],
      [{ ...assessment, definitionVersion: 2 }],
      [{ ...assessment, state: "absent" as const }],
    ])
      expect(getPublishedLocalActionResult("entry", tags).dimmed).toBe(false)
    expect(getLocalActionSilenceEntryIds(["entry"])).toEqual([])
  })

  it("同一条目的重复计数只匹配一次，条目、来源或发布规则改动后重新判断", () => {
    const subscriptions = useSubscriptionStore.getState().data
    const evaluate = vi.spyOn(publishedLocalFilters, "evaluatePublishedLocalFilters")
    const first = useEntryStore.getState().data.entry!
    const ruleSet = config()
    const rule = ruleSet.rules[0]!
    // 覆盖各级未读计数复用条目结果，同时订阅分类仍能独立使缓存失效。
    rule.when = {
      anyOf: [
        {
          allOf: [
            { field: "entry_title", operator: "regex", value: "^AI$" },
            { field: "category", operator: "eq", value: "技术" },
          ],
        },
      ],
    }
    try {
      useSubscriptionStore.setState({
        data: { "1": { category: "技术" } as SubscriptionModel },
      })
      setPublishedLocalFilters({ ownerId: "owner", ruleSet })
      expect(isEntryBlockedByLocalActions("entry")).toBe(true)
      expect(isEntryBlockedByLocalActions("entry")).toBe(true)
      expect(evaluate).toHaveBeenCalledTimes(1)

      useSubscriptionStore.setState({
        data: { "1": { category: "其他" } as SubscriptionModel },
      })
      expect(isEntryBlockedByLocalActions("entry")).toBe(false)
      expect(evaluate).toHaveBeenCalledTimes(2)

      rule.when = { anyOf: [{ allOf: [{ field: "entry_title", operator: "eq", value: "AI" }] }] }
      setPublishedLocalFilters({ ownerId: "owner", ruleSet })
      expect(isEntryBlockedByLocalActions("entry")).toBe(true)
      useEntryStore.setState({ data: { entry: { ...first, title: "其他" } } })
      expect(isEntryBlockedByLocalActions("entry")).toBe(false)
      expect(evaluate).toHaveBeenCalledTimes(4)
      useLocalActionStore.setState({ ownerKey: "another-account" })
      expect(isEntryBlockedByLocalActions("entry")).toBe(false)
      expect(evaluate).toHaveBeenCalledTimes(4)
    } finally {
      evaluate.mockRestore()
      useSubscriptionStore.setState({ data: subscriptions })
    }
  })

  // 虚化仅改变显示，发布、离线恢复和停用均沿用同一份规则快照。
  it("账号切换立刻失效，旧账号清理回调不能移除新账号镜像", () => {
    setPublishedLocalFilters({ ownerId: "owner", ruleSet: config() })
    useLocalActionStore.setState({ ownerKey: "other" })
    expect(isEntryBlockedByLocalActions("entry")).toBe(false)
    const other = config()
    other.ownerId = "other"
    other.rules.forEach((rule) => {
      rule.ownerId = "other"
    })
    setPublishedLocalFilters({ ownerId: "other", ruleSet: other })
    clearPublishedLocalFilters("owner")
    expect(isEntryBlockedByLocalActions("entry")).toBe(true)
    expect(() => setPublishedLocalFilters({ ownerId: "owner", ruleSet: other })).toThrow(
      "owner_mismatch",
    )
  })

  it("标签和 List 资格缺失不匹配，完整元数据同步后驱动规则生效", () => {
    const ruleSet = config()
    ruleSet.rules[0]!.when = {
      anyOf: [
        {
          allOf: [
            { field: "subscription_tag", operator: "contains_any", value: ["tag"] },
            { field: "list_id", operator: "in", value: ["list/2"] },
          ],
        },
      ],
    }
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    expect(isEntryBlockedByLocalActions("entry")).toBe(false)
    const previousRevision = usePublishedLocalFilterStore.getState().revision
    setPublishedLocalFilters({
      ownerId: "owner",
      ruleSet,
      sourceTags: [{ sourceKey: "feed/1", tagIds: ["tag"] }],
      listMemberships: [{ listKey: "list/2", feedIds: ["1"], complete: true, status: "complete" }],
    })
    expect(getPublishedLocalActionResult("entry").matchedRuleIds).toEqual(["canonical-rule"])
    expect(usePublishedLocalFilterStore.getState().revision).toBeGreaterThan(previousRevision)
  })

  it("只读镜像防止调用者继续修改已发布规则，禁用/AI-only 规则不执行普通动作", () => {
    const ruleSet = config()
    setPublishedLocalFilters({ ownerId: "owner", ruleSet })
    ruleSet.rules[0]!.enabled = false
    expect(isEntryBlockedByLocalActions("entry")).toBe(true)
    expect(
      evaluatePublishedLocalFilters(ruleSet, { source_id: "feed/1", contextId: "entry" }).blocked,
    ).toBe(false)
    ruleSet.rules[0]!.enabled = true
    ruleSet.rules[0]!.actions = [{ type: "ai_transform", prompt: "改写" }]
    expect(
      evaluatePublishedLocalFilters(ruleSet, { source_id: "feed/1", contextId: "entry" })
        .matchedRuleIds,
    ).toEqual([])
  })
})

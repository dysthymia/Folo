import { randomUUID } from "node:crypto"

import type { AutomationRule } from "@follow/information-core"
import { compileInstructions, requiredSemanticTagIds } from "@follow/information-core"
import { afterEach, describe, expect, it } from "vitest"

import { contentRuleConfig, migrateContentRules } from "./content-rule-migration"
import { Store } from "./store"

const stores: Store[] = []
afterEach(() => stores.splice(0).forEach((store) => store.close()))
function fixture() {
  const store = new Store(":memory:")
  stores.push(store)
  store.bindOwner("owner")
  store.replaceSources([
    { key: "feed/news", id: "news", kind: "feed", title: "新闻", category: null, view: 0 },
  ])
  const scope = { all: true as const }
  const actions: AutomationRule["actions"][number][] = [
    { type: "ai_classify", tagIds: ["topic:ai"] },
    { type: "ai_dedupe", scope },
    {
      type: "ai_aggregate",
      scope,
      mode: "same_event",
      createPrompt: "原来的创建要求",
      updatePrompt: "原来的更新要求",
    },
    { type: "local_filter", mode: "dim" },
  ]
  const draft = store.automation.draft()
  const rules = actions.map((action, index): AutomationRule => ({
    id: `rule-${index}`,
    ownerId: "owner",
    name: `原规则${index}`,
    version: 1,
    order: index,
    enabled: true,
    executionLocation: "processing_service",
    when: { anyOf: [{ allOf: [{ field: "source_id", operator: "in", value: ["feed/news"] }] }] },
    actions: [action],
  }))
  const saved = store.automation.saveDraft(
    { ...draft.config, formatVersion: 5, rules },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  store.schedule.save(
    {
      scope: { mode: "rules" },
      sourceKeys: ["feed/news"],
      historySince: "2026-11-01T00:00:00Z",
      timeZone: "Asia/Shanghai",
      enabled: false,
      runOnListLoad: false,
      times: ["08:00"],
    },
    0,
  )
  return { store, rules }
}

describe("保留原条件的三项规则替换", () => {
  it("分别保留已发布和未发布条件，仅开启三项新动作，原子保存开关", () => {
    const { store, rules } = fixture()
    const draft = store.automation.draft()
    const edited = {
      ...draft.config,
      rules: draft.config.rules.map((rule, index) =>
        index === 0
          ? {
              ...rule,
              when: {
                anyOf: [
                  {
                    allOf: [
                      {
                        field: "entry_title" as const,
                        operator: "contains" as const,
                        value: "未发布条件",
                      },
                    ],
                  },
                ],
              },
            }
          : rule,
      ),
    }
    store.automation.saveDraft(edited, draft.revision)
    migrateContentRules(store)
    const active = store.automation.effective().config!
    expect(active.rules.slice(0, 3).map((rule) => rule.when)).toEqual(
      rules.slice(0, 3).map((rule) => rule.when),
    )
    expect(store.automation.draft().config.rules[0]!.when).toEqual(edited.rules[0]!.when)
    expect(
      active.rules
        .slice(0, 3)
        .every(
          (rule) =>
            rule.enabled &&
            rule.actions.every((action) => "engine" in action && action.engine === "content"),
        ),
    ).toBe(true)
    expect(active.rules[3]!.enabled).toBe(false)
    expect(active.rules[1]!.actions[0]).toMatchObject({ scope: { all: true } })
    expect(active.rules[2]!.actions[0]).toMatchObject({
      createPrompt: "原来的创建要求",
      updatePrompt: "原来的更新要求",
    })
    expect(store.schedule.snapshot().config).toMatchObject({
      enabled: true,
      runOnListLoad: false,
      times: ["08:00"],
      historySince: "2026-11-01T00:00:00.000Z",
    })
  })

  it("新动作不再编译成旧分类、去重或聚合，混合旧动作不静默扩大替换", () => {
    const { store } = fixture()
    const config = contentRuleConfig(store.automation.effective().config!)
    const compiled = compileInstructions(config, { source_id: "feed/news", contextId: "feed/news" })
    expect(compiled.aggregates).toEqual([])
    expect(compiled.dedupes).toEqual([])
    expect(requiredSemanticTagIds(config)).toEqual([])
    expect(() =>
      contentRuleConfig({
        ...config,
        rules: [
          {
            ...config.rules[0]!,
            actions: [...config.rules[0]!.actions, { type: "local_filter", mode: "dim" }],
          },
        ],
      }),
    ).toThrow("invalid_rule_set")
  })
})

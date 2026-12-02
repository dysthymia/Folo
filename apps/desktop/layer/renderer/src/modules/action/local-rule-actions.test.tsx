// @vitest-environment jsdom
import type { AutomationRule } from "@follow/information-core"
import { compileInstructions, ruleSetSchema, ruleUsesAI } from "@follow/information-core"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { addLocalRuleAction, LocalRuleActions, removeLocalRuleAction } from "./local-rule-actions"
import { buildProcessingActionSummary } from "./unified-action-list"

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const render = (actions: AutomationRule["actions"]) =>
  renderToStaticMarkup(
    <LocalRuleActions
      actions={actions}
      onChange={vi.fn()}
      sources={[]}
      tags={[]}
      listMemberships={[]}
    />,
  )

describe("LocalRuleActions", () => {
  it("新增内容动作保留其他动作，分类隐藏旧选择并展示候选机制", () => {
    const original: AutomationRule["actions"] = [{ type: "local_filter", mode: "dim" }]
    const classified = addLocalRuleAction(original, "classify")
    expect(classified[0]).toEqual(original[0])
    expect(classified[1]).toMatchObject({ type: "ai_classify", engine: "content" })
    expect(addLocalRuleAction(classified, "classify")).toBe(classified)
    const next = addLocalRuleAction(addLocalRuleAction(classified, "dedupe"), "aggregate")
    expect(next[2]).toEqual({ type: "ai_dedupe", engine: "content", scope: { all: true } })
    expect(next[3]).toMatchObject({ type: "ai_aggregate", engine: "content" })
    const markup = render(next)
    expect(markup).toContain("processing.content_classify_hint")
    expect(markup).toContain("processing.content_dedupe_hint")
    expect(markup).toContain("processing.content_aggregate_hint")
    expect(markup).not.toContain("processing.semantic_picker")
  })

  it("attention保存明确级别与原因，不添加AI或强制独立展示策略", () => {
    const actions = addLocalRuleAction([], "attention")
    expect(actions).toEqual([
      { type: "attention", level: "important", reason: "关注本规则匹配的有据实质变化" },
    ])
    expect(addLocalRuleAction(actions, "attention")).toEqual(actions)
    expect(ruleUsesAI({ actions })).toBe(false)
    const markup = render(actions)
    expect(markup).toContain("processing.attention.rule_hint")
    expect(markup).not.toContain("textarea")
    expect(markup).not.toContain("standalone")
  })
  it("shows Prompt only after choosing an AI action, then removes exactly that action", async () => {
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    let actions: AutomationRule["actions"] = []
    const draw = () =>
      root.render(
        <LocalRuleActions
          actions={actions}
          onChange={(next) => {
            actions = next
            draw()
          }}
          sources={[]}
          tags={[]}
          listMemberships={[]}
        />,
      )
    try {
      await act(async () => draw())
      const choose = async (kind: string) => {
        await act(async () => {
          const select = container.querySelector("select")!
          select.value = kind
          select.dispatchEvent(new Event("change", { bubbles: true }))
        })
      }
      // 菜单新增虚化后可直接保存，也可单独移除，不出现 AI Prompt。
      await choose("dim")
      expect(actions).toEqual([{ type: "local_filter", mode: "dim" }])
      expect(container.querySelector("h4")?.textContent).toBe("automation.action.dim")
      expect(container.textContent).toContain("automation.action.dim_hint")
      expect(container.querySelector("textarea")).toBeNull()
      await act(async () => container.querySelector("button")!.click())
      expect(actions).toEqual([])
      await choose("block")
      expect(actions).toEqual([{ type: "local_filter", mode: "block" }])
      expect(container.querySelector("textarea")).toBeNull()
      await choose("filter")
      expect(actions[1]).toMatchObject({ type: "ai_transform" })
      expect(container.querySelector("textarea")?.value).toContain("disposition=hide")
      await act(async () => {
        container.querySelectorAll("button")[1]!.click()
      })
      expect(actions).toEqual([{ type: "local_filter", mode: "block" }])
      await choose("translate")
      expect(container.querySelector("textarea")?.value).toContain("逐段翻译为简体中文")
      expect(container.querySelectorAll("h4")[1]?.textContent).toBe("automation.action.translation")
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it("adds ordinary and AI actions without losing existing actions or leaving an empty Prompt", () => {
    const original: AutomationRule["actions"] = [
      { type: "presentation", policy: { rewrite: "deny" } },
      { type: "display", language: "ja" },
    ]
    const withBlock = addLocalRuleAction(original, "block")
    const withSummary = addLocalRuleAction(withBlock, "summary")
    expect(withSummary.slice(0, 3)).toEqual([...original, { type: "local_filter", mode: "block" }])
    expect(withSummary[3]).toMatchObject({ type: "ai_transform" })
    expect(withSummary[3]?.type === "ai_transform" && withSummary[3].prompt.length).toBeGreaterThan(
      0,
    )
    expect(removeLocalRuleAction(withSummary, 2)).toEqual([...original, withSummary[3]])
    expect(render(withSummary)).toContain("automation.action.remove")
  })

  it("虚化保存重载后保留动作名称，组合已有动作且不触发 AI", () => {
    const actions = addLocalRuleAction([{ type: "display", language: "ja" }], "dim")
    const config = ruleSetSchema.parse(
      JSON.parse(
        JSON.stringify({
          formatVersion: 4,
          ownerId: "owner",
          global: { version: 1, markdown: "" },
          rules: [
            {
              id: "dim",
              ownerId: "owner",
              name: "虚化",
              enabled: true,
              order: 0,
              when: { all: true },
              actions,
              version: 1,
              executionLocation: "processing_service",
            },
          ],
        }),
      ),
    )
    expect(config.rules[0]!.actions).toEqual(actions)
    expect(ruleUsesAI(config.rules[0]!)).toBe(false)
    expect(
      compileInstructions(config, { source_id: "feed/1", contextId: "feed/1" }).transformations,
    ).toEqual([])
    expect(render(config.rules[0]!.actions)).toContain("automation.action.dim_hint")
    expect(buildProcessingActionSummary(actions, (key) => key)).toContain("automation.action.dim")
  })

  it("保存重载后的翻译动作保留中文要求，并进入实际模型指令", () => {
    const original: AutomationRule["actions"] = [{ type: "local_filter", mode: "silence" }]
    const actions = addLocalRuleAction(original, "translate")
    const config = ruleSetSchema.parse(
      JSON.parse(
        JSON.stringify({
          formatVersion: 4,
          ownerId: "owner",
          global: { version: 1, markdown: "" },
          rules: [
            {
              id: "translation",
              ownerId: "owner",
              name: "翻译",
              enabled: true,
              order: 0,
              when: { all: true },
              actions,
              version: 1,
              executionLocation: "processing_service",
            },
          ],
        }),
      ),
    )
    expect(config.rules[0]!.actions[0]).toEqual(original[0])
    expect(config.rules[0]!.actions[1]).toMatchObject({
      type: "ai_transform",
      preset: { id: "P13" },
    })
    const compiled = compileInstructions(config, { source_id: "feed/1", contextId: "feed/1" })
    expect(compiled.transformations).toHaveLength(1)
    expect(compiled.transformations[0]!.prompt).toContain("逐段翻译为简体中文")
    expect(compiled.transformations[0]!.prompt).toContain("不要用摘要代替翻译")
    expect(compiled.transformations[0]!.prompt).toContain("不改变其他筛选规则的决定")
    expect(render(config.rules[0]!.actions)).toContain("automation.action.translation")
  })

  it("enables aggregation by default while preserving explicit policy and other actions", () => {
    const original: AutomationRule["actions"] = [
      { type: "local_filter", mode: "silence" },
      { type: "presentation", policy: { rewrite: "deny", standalone: "always" } },
    ]
    const next = addLocalRuleAction(original, "aggregate")
    expect(next[0]).toEqual(original[0])
    expect(next[1]).toEqual({
      type: "presentation",
      policy: { rewrite: "deny", standalone: "always", aggregation: "allow" },
    })
    expect(next[2]).toMatchObject({ type: "ai_aggregate", mode: "same_event" })
    expect(render(next)).toContain("automation.action.aggregate_policy_conflict")
    expect(addLocalRuleAction(next, "aggregate")).toBe(next)
  })

  it("keeps an explicit aggregation denial and exposes the existing action in advanced settings", () => {
    const original: AutomationRule["actions"] = [
      { type: "presentation", policy: { aggregation: "deny" } },
      { type: "ai_dedupe", scope: { all: true } },
    ]
    const next = addLocalRuleAction(original, "aggregate")
    expect(next[0]).toEqual(original[0])
    const html = render(next)
    expect(html).toContain("automation.action.aggregate_policy_conflict")
    expect(html).toContain("automation.action.dedupe_hint")
    expect(html).toContain("automation.action.advanced")
  })
})

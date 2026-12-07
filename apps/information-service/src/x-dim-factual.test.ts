import type { AutomationRule, RuleSet, TagAssessment } from "@follow/information-core"
import { describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ProcessingDecision } from "./processing-decision"
import { attachXDimMatches } from "./x-dim-matches"

describe("短帖的事实与虚化", () => {
  const tags: [TagAssessment["tagId"], TagAssessment["tagId"]] = [
    "signal:empty_opinion",
    "signal:pure_promotion",
  ]
  const rule: AutomationRule = {
    id: "low-value",
    ownerId: "a",
    name: "低信息原帖",
    version: 1,
    enabled: true,
    order: 0,
    executionLocation: "processing_service",
    actions: [{ type: "local_filter", mode: "dim", reviewMedia: "x_post" }],
    when: {
      anyOf: [
        {
          allOf: [
            { field: "entry_tag", operator: "contains_any", value: tags, minConfidence: 0.95 },
          ],
        },
      ],
    },
  }
  const config: RuleSet = {
    ownerId: "a",
    formatVersion: 5,
    global: { version: 1, markdown: "" },
    rules: [rule],
  }
  it.each([
    ["R.I.P. 林先生安详离世，享年87岁。", tags[0]!, false],
    ["Ada Zhang passed away at the age of 82.", tags[0]!, false],
    ["项目组宣布发布 v3.2，修复了导出错误。", tags[0]!, false],
    ["真的太牛了！下一个100倍！", tags[0]!, true],
    ["项目组宣布发布 v3.2，立刻填写我的邀请码。", tags[1]!, true],
  ])("按原文和生效的规则保留有确定信息的短讯：%s", async (content, tagId, dim) => {
    const tag: TagAssessment = {
      tagId,
      definitionVersion: 1,
      state: "present",
      confidence: 0.99,
      reason: "测试已存判断",
      evidenceIds: [],
    }
    const decision: ProcessingDecision = {
      schemaVersion: 2,
      fingerprint: "f",
      provider: "codex",
      model: "test",
      generatedAt: "",
      durationMs: 0,
      usage: null,
      status: "keep",
      title: "",
      summary: "",
      reason: "",
      labels: [],
      policy: { standalone: "auto", aggregation: "allow", rewrite: "allow" },
      sourceRole: "",
      context: { source_id: "feed/1", contextId: "feed/1", entry_tag: [tag] },
      facts: [],
      semantic: null,
      reused: true,
    }
    const reviewOpinion = vi.fn()
    const result = await attachXDimMatches({
      config,
      decision,
      entry: {
        id: "4",
        sourceKey: "feed/1",
        title: content,
        content,
        description: null,
        url: "https://x.com/test/status/1234",
        publishedAt: "2026-01-01T00:00:00Z",
        read: false,
      },
      text: content,
      aiConfig: new AIConfigStore("/tmp/unused-dim-test.json"),
      runtimeDir: "/tmp/unused-dim-test",
      signal: new AbortController().signal,
      reviewOpinion,
    })
    expect(Boolean(result.xDimMatches?.length)).toBe(dim)
    expect(reviewOpinion).not.toHaveBeenCalled()
  })
})

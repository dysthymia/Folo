import { randomUUID } from "node:crypto"

import type { RuleSet } from "@follow/information-core"

import { AutomationError } from "./automation-store"
import { resolveAIRuleSourceKeys } from "./processing-rule-scope"
import type { Store } from "./store"

const names = {
  ai_classify: "内容池：事件标签",
  ai_dedupe: "内容池：标签候选去重",
  ai_aggregate: "内容池：标签候选综述",
} as const
const supported = (type: string): type is keyof typeof names => type in names

// 只替换执行机制与名称，when、候选scope及用户Prompt原样保留；其他旧动作继续暂停。
export function contentRuleConfig(config: RuleSet): RuleSet {
  return {
    ...config,
    rules: config.rules.map((rule) => {
      const actions = rule.actions.filter((action) => supported(action.type))
      if (!actions.length) return { ...rule, enabled: false }
      if (actions.length !== rule.actions.length) throw new AutomationError("invalid_rule_set")
      return {
        ...rule,
        enabled: true,
        name: actions.length === 1 ? names[actions[0]!.type as keyof typeof names] : rule.name,
        actions: rule.actions.map((action) =>
          supported(action.type) ? { ...action, engine: "content" as const } : action,
        ),
      }
    }),
  }
}

// 部署时显式调用一次，使用原子升级入口分别保留草稿与已发布版本的条件。
export function migrateContentRules(store: Store, requestId = randomUUID()) {
  const draft = store.automation.draft()
  const active = store.automation.effective()
  const schedule = store.schedule.snapshot()
  if (!active.config) throw new AutomationError("invalid_rule_set")
  const config = contentRuleConfig(draft.config)
  const effectiveConfig = contentRuleConfig(active.config)
  let baseline = { adopted: 0, skipped: 0, alreadyApplied: false }
  const result = store.automation.upgradeRules(
    draft.revision,
    schedule.revision,
    requestId,
    () => ({ config, effectiveConfig }),
    () => {
      // 在同一原子发布中接纳合规旧缓存，再开启worker可见的总开关。
      baseline = store.contentStories.adoptPublishedInstructionBaseline()
      const previous = store.schedule.snapshot()
      store.schedule.save(
        {
          ...(previous.config ?? {
            historySince: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
            timeZone: "Asia/Shanghai",
            runOnListLoad: false,
          }),
          scope: { mode: "rules" },
          sourceKeys: resolveAIRuleSourceKeys(store),
          enabled: true,
        },
        previous.revision,
      )
    },
  )
  return { ...result, baseline }
}

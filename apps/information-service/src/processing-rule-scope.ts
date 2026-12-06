import type { AutomationRule, RuleInput, RuleSet } from "@follow/information-core"
import {
  legacyProcessingRules,
  matchConditions,
  ruleRequiresSemantics,
  ruleUsesAI,
} from "@follow/information-core"

import { processingRuleInput } from "./processing-context"
import type { Store } from "./store"

// 选源阶段只排除确定不匹配者；文章正文、作者等未知字段不能被当成 false。
export function resolveAIRuleSourceKeys(
  store: Store,
  config = store.automation.effective().config,
): string[] {
  const rules =
    config?.rules.filter(
      (rule) =>
        rule.enabled &&
        (ruleUsesAI(rule) ||
          ruleRequiresSemantics(rule) ||
          rule.actions.some((action) => action.type === "group_entries")),
    ) ?? []
  return resolveRuleSourceKeys(store, rules)
}

// 后台屏蔽与 AI 选源共用订阅条件，避免为已确定不匹配的来源拉取文章。
export function resolveRuleSourceKeys(store: Store, rules: readonly AutomationRule[]): string[] {
  if (!rules.length) return []
  // 同一次选源共用订阅快照，避免每个来源都重新读取并解析全部订阅。
  const sources = store.sources()
  const contextStore = {
    sources: () => sources,
    sourceSync: store.sourceSync,
    subscriptionTags: store.subscriptionTags,
  }
  return sources
    .filter((source) => {
      // 时间线隐藏的订阅和派生综述都不占用原文规则的扫描范围。
      if (
        source.hideFromTimeline ||
        source.origin === "generated" ||
        source.key.startsWith("generated:")
      )
        return false
      const context = processingRuleInput(
        contextStore,
        source.key,
        {
          id: "scope-preview",
          sourceKey: source.key,
          title: "",
          url: null,
          publishedAt: "1970-01-01T00:00:00.000Z",
          read: null,
          content: null,
          description: null,
        },
        null,
        false,
      )
      // 假条目只用于读取真实订阅身份，所有文章字段保持未知。
      context.entry_title = null
      context.entry_content = null
      context.entry_url = null
      context.entry_author = null
      // 即使条目构造器以后增加默认值，选源阶段也不能把尚未抓取的文章当成零字或缺失。
      context.language = null
      context.read = null
      context.collected = null
      context.entry_media_length = null
      context.entry_attachments_duration = null
      context.updated_at = null
      context.content_completeness = null
      context.visible_length = null
      context.platform = source.platform ?? null
      return rules.some((rule) => matchConditions(rule.when, context).state !== "no_match")
    })
    .map((source) => source.key)
    .sort()
}

// 语义条件本身可要求分类；未知不能被当作未命中而失去首次处理机会。
function pendingSemanticDependency(rule: AutomationRule, context: RuleInput): boolean {
  const conditions = [
    rule.when,
    ...rule.actions.flatMap((action) => ("scope" in action ? [action.scope] : [])),
  ]
  return conditions.some((set) => {
    if ("all" in set || matchConditions(set, context).state === "no_match") return false
    return set.anyOf.some(
      (group) =>
        matchConditions({ anyOf: [group] }, context).state !== "no_match" &&
        group.allOf.some(
          (condition) =>
            condition.field === "entry_tag" &&
            matchConditions({ anyOf: [{ allOf: [condition] }] }, context).state === "unknown",
        ),
    )
  })
}

export function matchesAIRule(config: RuleSet, context: RuleInput): boolean {
  return legacyProcessingRules(config).rules.some((rule) => {
    if (!rule.enabled) return false
    const match = matchConditions(rule.when, context).state
    if (ruleUsesAI(rule) && match === "match") return true
    return (
      match !== "no_match" &&
      ruleRequiresSemantics(rule) &&
      pendingSemanticDependency(rule, context)
    )
  })
}

export function activateRuleSchedule(store: Store) {
  // 已上线统一规则时，只核对配置；动态选源放在事务外的状态读取与后台执行。
  const previous = store.schedule.snapshot({ resolveSources: false })
  if (previous.config?.scope.mode === "rules" && previous.config.classification) return
  const active = store.automation.effective().config
  const hasAI =
    active?.rules.some(
      (rule) =>
        rule.enabled &&
        (ruleUsesAI(rule) ||
          ruleRequiresSemantics(rule) ||
          rule.actions.some((action) => action.type === "group_entries")),
    ) ?? false
  // 旧计划只在用户首次保存统一规则时迁移；保留原来的时间、历史边界和暂停状态。
  if (!previous.config && !hasAI) return
  const now = new Date()
  now.setHours(0, 0, 0, 0)
  return store.schedule.save(
    {
      ...(previous.config ?? {
        historySince: now.toISOString(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        enabled: true,
      }),
      scope: { mode: "rules" },
      // 旧计划在下一次规则发布时进入新内容模式，既有历史窗口和暂停状态仍保留。
      classification: previous.config?.classification ?? {
        mode: "new_content",
        enabledAt: new Date().toISOString(),
      },
      sourceKeys: resolveAIRuleSourceKeys(store, active),
    },
    previous.revision,
  )
}

// 历史任务沿用原指令与引用版本，但不能继续执行用户已停用或移除的 AI 动作。
export function runnableReleasedConfig(
  config: RuleSet,
  active: RuleSet | null | undefined,
  context?: RuleInput,
  allowClassification = true,
): RuleSet {
  config = legacyProcessingRules(config)
  active = active ? legacyProcessingRules(active) : active
  // 调用方按主动分类水位授权；仅去掉主动分类，entry_tag 依赖仍可驱动必要分析。
  if (!allowClassification)
    config = {
      ...config,
      rules: config.rules.flatMap((rule) => {
        const actions = rule.actions.filter((action) => action.type !== "ai_classify")
        return actions.length ? [{ ...rule, actions }] : []
      }),
    }
  if (!active) return config
  return {
    ...config,
    rules: config.rules.flatMap((rule) => {
      const current = active.rules.find(
        (candidate) => candidate.id === rule.id && candidate.enabled,
      )
      if (!current) return []
      // 文章标签尚未知时保留已授权的分类动作，确定不匹配的范围继续排除。
      const currentMatch = context ? matchConditions(current.when, context).state : "match"
      if (
        ruleRequiresSemantics(rule) &&
        (!ruleRequiresSemantics(current) || currentMatch === "no_match")
      )
        return []
      const actions = rule.actions.filter((action) => {
        if (!ruleUsesAI({ actions: [action] })) return true
        return (
          current.actions.some((candidate) => candidate.type === action.type) &&
          (currentMatch === "match" ||
            (currentMatch === "unknown" && ruleRequiresSemantics(current)))
        )
      })
      return actions.length ? [{ ...rule, actions }] : []
    }),
  }
}

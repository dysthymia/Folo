import type { AutomationRule, RuleInput, RuleSet, TagAssessment } from "@follow/information-core"
import {
  matchConditions,
  ruleInputFor,
  semanticTagDefinition,
  xStatusId,
} from "@follow/information-core"

import type { AIConfigStore } from "./ai-config"
import type { runCodexJson } from "./codex"
import type { ReadingEvidence } from "./content-reading-evidence"
import type { SourceEntry } from "./folo"
import { missingMaterialContext } from "./material-context"
import type { ProcessingDecision } from "./processing-decision"
import { protectWholeContentAssessments } from "./processing-semantic-prompt"
import { sourceText } from "./service"
import {
  canReviewXDimMedia,
  hasUnreviewedXDimMedia,
  hasXDimMedia,
  reviewXDimMedia,
} from "./x-dim-media"
import { reviewXShortOpinion } from "./x-short-opinion"

const mediaTags = [
  "signal:pure_promotion",
  "form:pure_entertainment",
  "signal:social_chatter",
  "signal:empty_opinion",
] as const
type MediaTag = (typeof mediaTags)[number]
const maxShortOpinionLength = 160
const shortOpinionConfidence = 0.95

// 简短讣告、数据发布或版本公告本身也能传递事实；只有可逐字指出的限定信息才能保护原帖。
function hasShortFactualUpdate(entry: SourceEntry) {
  const text = sourceText(entry.originalContent ?? entry.content ?? "")
    .normalize("NFKC")
    .trim()
  if (!text || text.length > 300) return false
  return (
    /\p{L}{2,}[^。!?！？\n]{0,45}(?:享年\s*\d{1,3}\s*[岁歲]|\b(?:died|passed away)\s+(?:at(?: the age of)?|aged)\s+\d{1,3}\b)/iu.test(
      text,
    ) ||
    /\p{L}{2,}[^。!?！？\n]{0,30}(?:宣布|公布|发布|發佈|released|announced)[^。!?！？\n]{0,40}(?:\bv\d+\.\d+(?:\.\d+)?\b|(?:上调|下调|上調|下調|raised|cut)\s*\d+(?:\.\d+)?\s*(?:个基点|個基點|basis points|bps)(?![a-z]))/iu.test(
      text,
    )
  )
}

export function isXDimRule(rule: AutomationRule) {
  return (
    rule.enabled &&
    rule.actions.length === 1 &&
    rule.actions[0]?.type === "local_filter" &&
    rule.actions[0].mode === "dim" &&
    rule.actions[0].reviewMedia === "x_post" &&
    !("all" in rule.when) &&
    rule.when.anyOf.some((group) =>
      group.allOf.some(
        (condition) =>
          condition.field === "entry_tag" &&
          condition.operator !== "not_contains_any" &&
          mediaTags.some((id) => condition.value.includes(id)),
      ),
    )
  )
}

// 私有的假设输入只用于匹配本规则的正向分支；其余来源、全文及标签条件照常核验。
function branchMatchesWithTag(
  rule: AutomationRule,
  context: RuleInput,
  decision: ProcessingDecision,
  tagId: MediaTag,
  confidence: number,
  requireShortTextBranch = false,
) {
  if ("all" in rule.when) return false
  const groups = rule.when.anyOf.filter(({ allOf }) => {
    // 只有显式包含完整度和短文长度上限的标签分支，才会触发额外的文本复核。
    if (
      requireShortTextBranch &&
      !(
        allOf.some(
          (c) =>
            c.field === "content_completeness" && c.operator === "eq" && c.value === "complete",
        ) &&
        allOf.some(
          (c) =>
            c.field === "visible_length" &&
            (c.operator === "lte" || c.operator === "lt" || c.operator === "eq") &&
            c.value <= maxShortOpinionLength,
        )
      )
    )
      return false
    return allOf.some(
      (condition) =>
        condition.field === "entry_tag" &&
        condition.operator !== "not_contains_any" &&
        condition.value.includes(tagId),
    )
  })
  if (!groups.length) return false
  const assessment: TagAssessment = {
    tagId,
    definitionVersion: semanticTagDefinition(tagId)!.definitionVersion,
    state: "present",
    confidence,
    reason: "X 原帖展示复核",
    evidenceIds: [],
  }
  const entryTags = protectWholeContentAssessments(
    [...(context.entry_tag ?? []).filter((item) => item.tagId !== tagId), assessment],
    decision.ruleSemanticProfiles?.[rule.id]?.profile.substantiveContribution ??
      decision.semanticProfile?.substantiveContribution,
  )
  if (entryTags.find((item) => item.tagId === tagId)?.state !== "present") return false
  // 含其它候选标签的 OR 条件也必须由本次标签达到该分支的实际置信度。
  const branches = groups.map((group) => ({
    allOf: group.allOf.map((condition) =>
      condition.field === "entry_tag" &&
      condition.operator === "contains_any" &&
      condition.value.includes(tagId)
        ? { ...condition, value: [tagId] }
        : condition,
    ),
  }))
  return (
    matchConditions({ anyOf: branches }, { ...context, entry_tag: entryTags }).state === "match"
  )
}

export async function attachXDimMatches(input: {
  config: RuleSet
  decision: ProcessingDecision
  entry: SourceEntry
  text: string
  aiConfig: AIConfigStore
  runtimeDir: string
  signal: AbortSignal
  purpose?: "entry" | "preview"
  reviewExecute?: (step: string) => typeof runCodexJson
  review?: typeof reviewXDimMedia
  reviewOpinion?: typeof reviewXShortOpinion
  sharedReading?: (entry: SourceEntry) => { reading: ReadingEvidence } | null
}): Promise<ProcessingDecision> {
  const { entry, decision } = input
  // 旧缓存只能复用基础分析；展示结论总是按当前条目材料和授权版本重新生成。
  const base = decision.xDimMatches ? { ...decision, xDimMatches: undefined } : decision
  const rules = input.config.rules.filter(isXDimRule)
  if (!rules.length || !xStatusId(entry.url)) return base
  const shared = input.sharedReading?.(entry)?.reading
  // 可核对的新事实或分析无需再复核为“空洞观点”；独立广告分支仍按用户规则匹配。
  const protectsFact =
    hasShortFactualUpdate(entry) ||
    Boolean(
      shared?.quotes.length &&
      (shared.kind === "analysis" || shared.kind === "development" || shared.kind === "correction"),
    )
  const usableTag = (tag: MediaTag) => !protectsFact || tag === "signal:pure_promotion"
  const matches: NonNullable<ProcessingDecision["xDimMatches"]> = []
  const needsMedia = hasUnreviewedXDimMedia(entry)
  // 历史图片已读标记没有可用于本规则的视觉结论，不能仅凭文本推断图中也只有噪声。
  if (!needsMedia && hasXDimMedia(entry)) return base
  const candidates = []
  const shortOpinions: AutomationRule[] = []
  for (const rule of rules) {
    const rawContext = ruleInputFor(rule.id, decision.context)
    const context = protectsFact
      ? {
          ...rawContext,
          entry_tag: rawContext.entry_tag?.filter(
            (tag) => !mediaTags.some((id) => id === tag.tagId && !usableTag(id)),
          ),
        }
      : rawContext
    if (needsMedia) {
      if (
        mediaTags.some(
          (tag) => usableTag(tag) && branchMatchesWithTag(rule, context, decision, tag, 1),
        )
      )
        candidates.push({ rule, context })
      continue
    }
    const result = matchConditions(rule.when, context)
    if (result.state !== "match") {
      const profile = decision.ruleSemanticProfiles?.[rule.id]?.profile ?? decision.semanticProfile
      const contribution = profile?.substantiveContribution
      const opinion = context.entry_tag?.find((tag) => tag.tagId === "signal:empty_opinion")
      // 只把完整短帖中已确认缺少实质贡献、但「空泛观点」仍待判断的候选交给复核。
      // 其它条件继续按用户的原规则匹配，复核结果不会改写共享标签。
      if (
        opinion &&
        opinion.state !== "absent" &&
        profile?.materialCoverage === "complete" &&
        contribution?.state === "absent" &&
        (contribution.confidence ?? 0) >= shortOpinionConfidence &&
        context.content_completeness === "complete" &&
        context.visible_length != null &&
        context.visible_length > 0 &&
        context.visible_length <= maxShortOpinionLength &&
        branchMatchesWithTag(
          rule,
          context,
          decision,
          "signal:empty_opinion",
          shortOpinionConfidence,
          true,
        )
      )
        shortOpinions.push(rule)
      continue
    }
    const group = result.groups.find((items) => items.every((item) => item.state === "match"))
    const positiveTags = group?.flatMap(({ condition }) =>
      condition.field === "entry_tag" && condition.operator !== "not_contains_any"
        ? condition.value
        : [],
    )
    const reason = context.entry_tag?.find(
      (tag) => tag.state === "present" && positiveTags?.includes(tag.tagId),
    )?.reason
    matches.push({
      ruleId: rule.id,
      ruleVersion: rule.version,
      reason: reason ?? "原帖全文符合规则条件",
    })
  }
  if (candidates.length && canReviewXDimMedia(entry)) {
    const verdict = await (input.review ?? reviewXDimMedia)(input).catch(() => null)
    input.signal.throwIfAborted()
    if (verdict && usableTag(verdict.tagId)) {
      for (const { rule, context } of candidates) {
        if (branchMatchesWithTag(rule, context, decision, verdict.tagId, verdict.confidence))
          matches.push({ ruleId: rule.id, ruleVersion: rule.version, reason: verdict.reason })
      }
    }
  }
  if (shortOpinions.length && missingMaterialContext(entry).length === 0) {
    // 同一篇只复核一次。失败、无依据或取消均不能造成虚化。
    const reason = await (input.reviewOpinion ?? reviewXShortOpinion)(input).catch(() => null)
    input.signal.throwIfAborted()
    if (reason)
      for (const rule of shortOpinions)
        matches.push({ ruleId: rule.id, ruleVersion: rule.version, reason })
  }
  return matches.length ? { ...base, xDimMatches: matches } : base
}

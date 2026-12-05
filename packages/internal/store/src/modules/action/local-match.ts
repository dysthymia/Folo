import type { RuleInput, TagAssessment } from "@follow/information-core"
import { visibleLength, xStatusId } from "@follow/information-core"
import type { ActionFeedField, ActionFilterItem, ActionOperation } from "@follow-app/client-sdk"

import { isEntryStarred } from "../collection/getter"
import { getEntry } from "../entry/getter"
import type { EntryModel } from "../entry/types"
import { getFeedById } from "../feed/getter"
import { getSubscriptionByEntryId, getSubscriptionByFeedId } from "../subscription/getter"
import type { SubscriptionModel } from "../subscription/types"
import { useLocalActionStore } from "./local-store"
import {
  evaluatePublishedLocalFilters,
  usePublishedLocalFilterStore,
} from "./published-local-filters"
import type { ActionItem } from "./store"

type LocalActionStatus = "collected" | "read" | "unread"

export interface LocalActionEntryContext {
  category: string
  entryAttachmentsDuration: number
  entryAuthor: string
  entryContent: string
  entryMediaLength: number
  entryTitle: string
  entryUrl: string
  feedTitle: string
  feedUrl: string
  siteUrl: string
  status: LocalActionStatus
  view?: number
}

const getTextValue = (value: string | null | undefined) => value ?? ""

const sumAttachmentDuration = (entry: EntryModel) =>
  (entry.attachments ?? []).reduce((duration, attachment) => {
    const nextDuration = Number(attachment.duration_in_seconds ?? 0)
    return Number.isFinite(nextDuration) ? duration + nextDuration : duration
  }, 0)

const buildEntryContent = (entry: EntryModel) =>
  [entry.description, entry.content, entry.readabilityContent].filter(Boolean).join("\n")

// 列表 description 是预览，不代表全文；仅解析官方同步的原正文，显式截断不计长度。
const inspectEntryBody = (content: string | null | undefined) => {
  if (!content?.trim() || typeof document === "undefined") return null
  const template = document.createElement("template")
  template.innerHTML = content
  const contextual = template.content.querySelector("blockquote") !== null
  const htmlMedia =
    template.content.querySelector("img,video,audio,picture,source,iframe,svg") !== null ||
    [...template.content.querySelectorAll("a[href]")].some((link) =>
      /^(?:https?:)?\/\/(?:pic\.twitter\.com|pbs\.twimg\.com|video\.twimg\.com)\//iu.test(
        link.getAttribute("href") ?? "",
      ),
    )
  for (const element of template.content.querySelectorAll("script,style,noscript,iframe"))
    element.remove()
  for (const element of template.content.querySelectorAll("p,div,br,li,h1,h2,h3,article,section"))
    element.append("\n")
  const text = (template.content.textContent ?? "").trim()
  const incomplete =
    /\b(?:show more|tweet unavailable|thread continues)\b|显示更多|展开全文|串文未完|线程内容未加载|引用原帖(?:未读取|不可用|见链接)|原帖不可用|(?:…|\.{3})$/iu.test(
      text,
    )
  if (!text || incomplete) return null
  // 串文、引用和依赖外链的材料由后台核验，不以客户端预览代替它们。
  const relatedMaterial =
    contextual ||
    /(?:^|\n)\s*\d+\/(?:[2-9]|[1-9]\d+)\s|详见|原文见|正文见|全文见|read (?:the )?(?:full|complete)/iu.test(
      text,
    )
  return { text, htmlMedia, relatedMaterial }
}

const getSubscriptionTitle = (subscription: SubscriptionModel | undefined, feedTitle: string) =>
  getTextValue(subscription?.title) || feedTitle

const getLocalActionSubscription = (entry: EntryModel) =>
  getSubscriptionByEntryId(entry.id) ||
  (entry.feedId ? getSubscriptionByFeedId(entry.feedId) : undefined)

export const buildLocalActionEntryContext = (entryId: string): LocalActionEntryContext | null => {
  const entry = getEntry(entryId)
  if (!entry) return null

  const feed = entry.feedId ? getFeedById(entry.feedId) : undefined
  const subscription = getLocalActionSubscription(entry)
  const feedTitle = getTextValue(feed?.title)

  return {
    category: getTextValue(subscription?.category),
    entryAttachmentsDuration: sumAttachmentDuration(entry),
    entryAuthor: getTextValue(entry.author),
    entryContent: buildEntryContent(entry),
    entryMediaLength: entry.media?.length ?? 0,
    entryTitle: getTextValue(entry.title),
    entryUrl: getTextValue(entry.url),
    feedTitle: getSubscriptionTitle(subscription, feedTitle),
    feedUrl: getTextValue(feed?.url),
    siteUrl: getTextValue(feed?.siteUrl),
    status: isEntryStarred(entry.id) ? "collected" : entry.read ? "read" : "unread",
    view: subscription?.view,
  }
}

const getConditionValue = (
  context: LocalActionEntryContext,
  field: ActionFeedField,
): number | string | undefined => {
  switch (field) {
    case "category": {
      return context.category
    }
    case "entry_attachments_duration": {
      return context.entryAttachmentsDuration
    }
    case "entry_author": {
      return context.entryAuthor
    }
    case "entry_content": {
      return context.entryContent
    }
    case "entry_media_length": {
      return context.entryMediaLength
    }
    case "entry_title": {
      return context.entryTitle
    }
    case "entry_url": {
      return context.entryUrl
    }
    case "feed_url": {
      return context.feedUrl
    }
    case "site_url": {
      return context.siteUrl
    }
    case "status": {
      return context.status
    }
    case "title": {
      return context.feedTitle
    }
    case "view": {
      return context.view
    }
    default: {
      return undefined
    }
  }
}

const hasComparableValue = (value: ActionFilterItem["value"] | undefined) => {
  if (value === undefined || value === null) return false
  return typeof value !== "string" || value.length > 0
}

const compareNumber = (
  actualValue: number | string | undefined,
  expectedValue: ActionFilterItem["value"],
  operator: ActionOperation,
) => {
  const actualNumber = Number(actualValue)
  const expectedNumber = Number(expectedValue)

  if (!Number.isFinite(actualNumber) || !Number.isFinite(expectedNumber)) return false

  switch (operator) {
    case "eq": {
      return actualNumber === expectedNumber
    }
    case "gt": {
      return actualNumber > expectedNumber
    }
    case "lt": {
      return actualNumber < expectedNumber
    }
    case "not_eq": {
      return actualNumber !== expectedNumber
    }
    default: {
      return false
    }
  }
}

const compareText = (
  actualValue: number | string | undefined,
  expectedValue: ActionFilterItem["value"],
  operator: ActionOperation,
) => {
  const actualText = String(actualValue ?? "")
  const expectedText = String(expectedValue)

  switch (operator) {
    case "contains": {
      return actualText.includes(expectedText)
    }
    case "eq": {
      return actualText === expectedText
    }
    case "not_contains": {
      return !actualText.includes(expectedText)
    }
    case "not_eq": {
      return actualText !== expectedText
    }
    case "regex": {
      try {
        return new RegExp(expectedText).test(actualText)
      } catch {
        return false
      }
    }
    default: {
      return false
    }
  }
}

const isNumericField = (field: ActionFeedField) =>
  field === "entry_media_length" || field === "entry_attachments_duration" || field === "view"

export const doesLocalActionConditionMatch = (
  context: LocalActionEntryContext,
  condition: ActionFilterItem,
) => {
  if (!condition.field || !condition.operator) return false
  if (!hasComparableValue(condition.value)) return false

  const actualValue = getConditionValue(context, condition.field)
  if (isNumericField(condition.field)) {
    return compareNumber(actualValue, condition.value, condition.operator)
  }

  return compareText(actualValue, condition.value, condition.operator)
}

export const doesLocalActionRuleMatch = (rule: ActionItem, context: LocalActionEntryContext) => {
  if (rule.result.disabled) return false
  if (rule.condition.length === 0) return true

  return rule.condition.some(
    (conditionGroup) =>
      conditionGroup.length > 0 &&
      conditionGroup.every((condition) => doesLocalActionConditionMatch(context, condition)),
  )
}

const getLocalMatchedRules = (entryId: string) => {
  const context = buildLocalActionEntryContext(entryId)
  if (!context) return []

  return useLocalActionStore
    .getState()
    .rules.filter((rule) => doesLocalActionRuleMatch(rule, context))
}

export const getLocalActionMatchedRules = (entryId: string) => getLocalMatchedRules(entryId)

const getActivePublishedLocalFilters = () => {
  const { snapshot } = usePublishedLocalFilterStore.getState()
  const { ownerKey, isHydrated } = useLocalActionStore.getState()
  // 同账号可继续使用最后成功的发布快照，换账号和退出登录立即停止旧账号规则。
  return snapshot && isHydrated && snapshot.ownerId === ownerKey ? snapshot : null
}

export const getPublishedLocalActionResult = (
  entryId: string,
  entryTags?: readonly TagAssessment[] | null,
  includeXText = true,
) => {
  const snapshot = getActivePublishedLocalFilters()
  const empty = { blocked: false, silenced: false, dimmed: false, matchedRuleIds: [] as string[] }
  if (!snapshot) return empty
  const entry = getEntry(entryId)
  const context = buildLocalActionEntryContext(entryId)
  if (!entry || !context) return empty
  const sourceKind = entry.inboxHandle ? "inbox" : "feed"
  const entrySourceId = entry.inboxHandle || entry.feedId
  const source = snapshot.sources?.find(
    (item) => item.kind === sourceKind && item.id === entrySourceId,
  )
  const sourceId = source?.key ?? (entrySourceId ? `${sourceKind}/${entrySourceId}` : null)
  const listMembership: NonNullable<RuleInput["list_id"]> = {}
  for (const list of snapshot.listMemberships ?? []) {
    listMembership[list.listKey] =
      list.complete && list.status === "complete" && entry.feedId
        ? list.feedIds.includes(entry.feedId)
        : null
  }
  const needsXBody =
    includeXText &&
    sourceKind === "feed" &&
    !!entrySourceId &&
    xStatusId(entry.url) !== null &&
    snapshot.ruleSet.rules.some(
      (rule) =>
        rule.enabled &&
        rule.actions.some(
          (action) => action.type === "local_filter" && action.reviewMedia === "x_post",
        ),
    )
  const body = needsXBody ? inspectEntryBody(entry.content) : null
  const input: RuleInput = {
    source_id: sourceId,
    contextId: sourceId ?? entryId,
    title: context.feedTitle,
    category: context.category,
    category_ref:
      context.category && context.view != null
        ? { view: context.view, name: context.category }
        : null,
    view: context.view,
    entry_author: context.entryAuthor,
    entry_content: context.entryContent,
    entry_title: context.entryTitle,
    entry_url: context.entryUrl,
    entry_media_length: context.entryMediaLength,
    entry_attachments_duration: context.entryAttachmentsDuration,
    feed_url: context.feedUrl,
    site_url: context.siteUrl,
    // 标签来自当前正文的服务端批量投影，缺失时不触发依赖标签的普通动作。
    entry_tag: entryTags ? [...entryTags] : null,
    read: !!entry.read,
    collected: isEntryStarred(entryId),
    subscription_tag:
      snapshot.sourceTags && sourceId
        ? [...(snapshot.sourceTags.find((binding) => binding.sourceKey === sourceId)?.tagIds ?? [])]
        : null,
    list_id: listMembership,
  }
  // 只为 X 虚化补全原帖字段，不能给已有屏蔽／静音规则增加新的命中范围。
  const xTextInput: RuleInput | undefined =
    body &&
    !body.relatedMaterial &&
    !body.htmlMedia &&
    context.entryMediaLength === 0 &&
    !entry.attachments?.length
      ? {
          ...input,
          platform: "x",
          content_completeness: "complete",
          visible_length: visibleLength(body.text, true),
          entry_content: body.text,
          // 通用标签还未在本机核验原帖版本；X 标签分支由含正文证据的后台结果决定。
          entry_tag: null,
        }
      : undefined
  return evaluatePublishedLocalFilters(snapshot.ruleSet, input, xTextInput)
}

// 视图、分组、订阅和列表会重复检查同一条目。只复用输入未变时的屏蔽结果，
// 条目实体从缓存移除后允许自动回收，未读计数仍自行按各自范围去重。
const blockedEntries = new WeakMap<
  EntryModel,
  {
    rules: readonly ActionItem[]
    snapshot: ReturnType<typeof getActivePublishedLocalFilters>
    feed: ReturnType<typeof getFeedById>
    subscription: SubscriptionModel | undefined
    collected: boolean
    blocked: boolean
  }
>()

export const isEntryBlockedByLocalActions = (entryId: string) => {
  const entry = getEntry(entryId)
  if (!entry) return false
  const { rules } = useLocalActionStore.getState()
  const snapshot = getActivePublishedLocalFilters()
  const feed = getFeedById(entry.feedId)
  const subscription = getLocalActionSubscription(entry)
  const collected = isEntryStarred(entry.id)
  const cached = blockedEntries.get(entry)
  if (
    cached &&
    cached.rules === rules &&
    cached.snapshot === snapshot &&
    cached.feed === feed &&
    cached.subscription === subscription &&
    cached.collected === collected
  )
    return cached.blocked

  const blocked =
    getLocalMatchedRules(entryId).some((rule) => rule.result.block) ||
    getPublishedLocalActionResult(entryId, undefined, false).blocked
  blockedEntries.set(entry, { rules, snapshot, feed, subscription, collected, blocked })
  return blocked
}

export const isEntrySilencedByLocalActions = (entryId: string) => {
  if (isEntryBlockedByLocalActions(entryId)) return false

  return (
    getLocalMatchedRules(entryId).some((rule) => rule.result.silence) ||
    getPublishedLocalActionResult(entryId, undefined, false).silenced
  )
}

export const filterLocalActionEntryIds = (entryIds: string[]) =>
  entryIds.filter((entryId) => !isEntryBlockedByLocalActions(entryId))

export const getLocalActionSilenceEntryIds = (entryIds: string[]) =>
  entryIds.filter((entryId) => {
    const entry = getEntry(entryId)
    return entry && !entry.read && isEntrySilencedByLocalActions(entryId)
  })

// 仅对启用后新进入的未读原文执行跨端同步，旧库存和虚化条目保持原读态。
export const getNewBlockedEntryIds = (
  entryIds: string[],
  since: number,
  queued: ReadonlySet<string>,
) =>
  entryIds.filter((id) => {
    if (queued.has(id)) return false
    const entry = getEntry(id)
    return (
      entry?.read === false &&
      Boolean(entry.feedId || entry.inboxHandle) &&
      +new Date(entry.insertedAt) >= since &&
      isEntryBlockedByLocalActions(id)
    )
  })

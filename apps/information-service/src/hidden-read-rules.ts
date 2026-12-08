import type { AutomationRule } from "@follow/information-core"
import { matchConditions } from "@follow/information-core"

import type { FoloReader, Source, SourceEntry } from "./folo"
import type { PendingHiddenRead } from "./hidden-read-sync"
import { processingRuleInput } from "./processing-context"
import { resolveRuleSourceKeys } from "./processing-rule-scope"
import { sourceText } from "./service"
import { sqliteBusyCode } from "./sqlite-write"
import type { Store } from "./store"

const PAGE_SIZE = 40
const PAGES_PER_GROUP = 2

export function publishedBlockRules(store: Store): AutomationRule[] {
  return (
    store.automation
      .effective()
      .config?.rules.filter(
        (rule) =>
          rule.enabled &&
          rule.actions.some((action) => action.type === "local_filter" && action.mode === "block"),
      ) ?? []
  )
}

export function isBlockedByRule(
  store: Store,
  source: Source | undefined,
  entry: SourceEntry,
  rules: readonly AutomationRule[],
) {
  if (!source || source.hideFromTimeline || !rules.length) return false
  const text = entry.content ? sourceText(entry.content) : null
  const context = processingRuleInput(store, source.key, entry, text, Boolean(text))
  // 元数据不全时保留未知，尤其不能让「不包含」命中仅有预览、没有正文的文章。
  if (text === null) context.visible_length = null
  return rules.some((rule) => matchConditions(rule.when, context).state === "match")
}

export function existingHiddenReadIds(store: Store) {
  // 汇总首次确认成员时才产生已读回执；启动前已有标签的原文仍须随新汇总入队。
  return new Set([
    ...store.contentDedupe
      .roles()
      .filter((role) => role.kind === "merged")
      .map((role) => role.itemId),
    ...store.contentStoryPublications.coverage().map((row) => row.itemId),
  ])
}

// 官方请求前只读取本批涉及的隐藏结果。即使登录过程中改了规则，也必须重新核对当前成员。
export function hiddenReadEligibility(store: Store, items: readonly PendingHiddenRead[]) {
  const reasons = new Set(items.map((item) => item.reason))
  const merged = new Set(
    reasons.has("dedupe")
      ? store.contentDedupe
          .roles()
          // 同一原帖的阅读折叠保留官方读态，也不复用历史的语义去重回执。
          .filter((role) => role.kind === "merged" && !role.sameOriginal)
          .map((role) => role.itemId)
      : [],
  )
  const publicationMembers = (rows: readonly { sourceKey: string; itemId: string }[]) =>
    new Set(rows.map((row) => JSON.stringify([row.sourceKey, row.itemId])))
  const stories = publicationMembers(
    reasons.has("story") ? store.contentStoryPublications.coverage() : [],
  )
  const roundups = publicationMembers(
    reasons.has("roundup") ? store.contentRoundups.coverage() : [],
  )
  // 独立去重候选等候登录期间也可能加入了汇总。发送前复核，其他理由仍各自判断。
  const roundupMembers = reasons.has("dedupe") ? store.contentRoundups.coveredItemIds() : undefined
  const sources = new Map(
    reasons.has("subscription") || reasons.has("block")
      ? store.sources().map((source) => [source.key, source])
      : [],
  )
  const blockRules = reasons.has("block") ? publishedBlockRules(store) : []
  return (item: PendingHiddenRead) => {
    if (item.reason === "dedupe") return merged.has(item.id) && !roundupMembers?.has(item.id)
    if (item.reason === "story" || item.reason === "roundup") {
      const members = item.reason === "roundup" ? roundups : stories
      return members.has(JSON.stringify([item.sourceKey, item.id]))
    }
    const source = sources.get(item.sourceKey)
    if (item.reason === "subscription") return source?.hideFromTimeline === true
    const entry = item.observed ?? store.entry(item.sourceKey, item.id)
    return Boolean(entry && isBlockedByRule(store, source, entry, blockRules))
  }
}

export async function scanRecentHiddenReads(options: {
  store: Store
  reader: () => Promise<Pick<FoloReader, "session" | "unreadPage">>
  signal: AbortSignal
  now?: number
}) {
  const { store, signal } = options
  const now = options.now ?? Date.now()
  const owner = store.ownerId
  const enabled = () =>
    !signal.aborted && store.ownerId === owner && store.schedule.snapshot().config?.enabled === true
  if (!owner || !enabled()) return null
  const since = await store.waitForWrite(() =>
    enabled() ? store.hiddenRead.recentStart(owner, now) : null,
  )
  if (since === null) return null
  const release = store.automation.effective().releaseVersion
  const rules = publishedBlockRules(store)
  const ruleSources = new Set(resolveRuleSourceKeys(store, rules))
  const sources = store
    .sources()
    .filter(
      (source) =>
        source.origin !== "generated" &&
        source.kind !== "x_search" &&
        (source.hideFromTimeline || ruleSources.has(source.key)),
    )
  if (!sources.length) return null

  const groups: Source[][] = []
  const feeds = new Map<number, Source[]>()
  for (const source of sources) {
    if (source.kind !== "feed") groups.push([source])
    else {
      const view = feeds.get(source.view) ?? []
      view.push(source)
      feeds.set(source.view, view)
    }
  }
  for (const view of feeds.values()) {
    // 同一视图合并读取，限制每个请求的订阅数及每轮翻页量。
    for (let start = 0; start < view.length; start += 100)
      groups.push(view.slice(start, start + 100))
  }

  const needsContent = rules.some(
    (rule) =>
      "anyOf" in rule.when &&
      rule.when.anyOf.some((group) =>
        group.allOf.some(({ field }) =>
          ["entry_content", "visible_length", "content_completeness"].includes(field),
        ),
      ),
  )
  let queued = 0
  let deferred = false
  try {
    const reader = await options.reader()
    if ((await reader.session()).ownerId !== owner) return { queued, deferred: true }
    const stillAuthorized = () =>
      enabled() && store.automation.effective().releaseVersion === release
    for (let start = 0; start < groups.length && stillAuthorized(); start += 4) {
      const batches = await Promise.allSettled(
        groups.slice(start, start + 4).map(async (group) => {
          let cursor: string | undefined
          const recent: SourceEntry[] = []
          for (let page = 0; page < PAGES_PER_GROUP; page++) {
            if (signal.aborted) break
            const rows = await reader.unreadPage(group, {
              signal,
              cursor,
              sortOrder: "desc",
              limit: PAGE_SIZE,
              withContent: needsContent && group.some((source) => ruleSources.has(source.key)),
            })
            recent.push(...rows.filter((entry) => Date.parse(entry.insertedAt ?? "") >= since))
            const last = rows.at(-1)?.publishedAt
            if (rows.length < PAGE_SIZE || !last || (cursor && last >= cursor)) break
            cursor = last
          }
          return recent
        }),
      )
      if (!stillAuthorized()) break
      const currentSources = new Map(store.sources().map((source) => [source.key, source]))
      for (const batch of batches) {
        if (batch.status === "rejected") {
          deferred = true
          continue
        }
        const matches: { entry: SourceEntry; reason: "subscription" | "block" }[] = []
        for (const entry of batch.value) {
          const source = currentSources.get(entry.sourceKey)
          if (source?.hideFromTimeline) matches.push({ entry, reason: "subscription" })
          else if (isBlockedByRule(store, source, entry, rules))
            matches.push({ entry, reason: "block" })
        }
        // 只在本地入队时等锁。来源请求已完成，等待期间仍复核账号和总开关。
        queued += await store.waitForWrite(() =>
          signal.aborted || store.ownerId !== owner || !stillAuthorized()
            ? 0
            : store.hiddenRead.queueRecent(owner, matches, options.now ?? Date.now()),
        )
      }
    }
  } catch (error) {
    if (sqliteBusyCode(error)) throw error
    if (!signal.aborted) deferred = true
  }
  return queued || deferred ? { queued, ...(deferred && { deferred }) } : null
}

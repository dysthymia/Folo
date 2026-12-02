import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { AutomationRule, RuleInput, RuleSet } from "@follow/information-core"
import { matchConditions } from "@follow/information-core"

import type { ContentTagEntry } from "./content-tags"
import type { Source, SourceEntry } from "./folo"
import { readRevision } from "./processing-cache-revision"
import { processingRuleInput } from "./processing-context"
import { sourceText } from "./service"
import type { Store } from "./store"

export type ContentOperation = "tags" | "dedupe" | "stories"
export type ContentGroupOperation = Exclude<ContentOperation, "tags">

// 运行授权、候选范围与历史阅读分开；标签不能扩大规则允许的操作。
export interface ContentAutomationPolicy {
  version(): string
  queueVersion?(): string
  storyInstructions?(entries: readonly ContentTagEntry[], update: boolean): string
  storyInstructionVersion?(entries: readonly ContentTagEntry[]): string
  allows(operation: ContentOperation, entry: ContentTagEntry): boolean
  allowsTagging?(entry: ContentTagEntry): boolean
  allowsPublished?(operation: ContentOperation, entry: ContentTagEntry): boolean
  allowsPair(
    operation: ContentGroupOperation,
    left: ContentTagEntry,
    right: ContentTagEntry,
  ): boolean
  allowsGroup(operation: ContentGroupOperation, entries: readonly ContentTagEntry[]): boolean
  allowsPublishedGroup(
    operation: ContentGroupOperation,
    entries: readonly ContentTagEntry[],
  ): boolean
  canHide(
    operation: ContentGroupOperation,
    entry: ContentTagEntry,
    entries: readonly ContentTagEntry[],
  ): boolean
}

type ContextStore = Pick<
  Store,
  "sources" | "sourceSync" | "subscriptionTags" | "automation" | "schedule"
>
type ContentAction = Extract<
  AutomationRule["actions"][number],
  { type: "ai_classify" | "ai_dedupe" | "ai_aggregate" }
>
const actionType = { tags: "ai_classify", dedupe: "ai_dedupe", stories: "ai_aggregate" } as const
const sourceFields = new Set([
  "source_id",
  "view",
  "category_ref",
  "category",
  "title",
  "site_url",
  "feed_url",
  "subscription_tag",
  "list_id",
])
const conditions = (rule: AutomationRule) =>
  [
    rule.when,
    ...rule.actions.flatMap((action) =>
      action.type === "ai_dedupe" || action.type === "ai_aggregate" ? [action.scope] : [],
    ),
  ].flatMap((set) => ("anyOf" in set ? set.anyOf.flatMap((group) => group.allOf) : []))

/** 当前已发布规则是唯一运行授权；草稿、未知条件和候选范围均不能扩大触发范围。 */
export class RuleContentAutomationPolicy implements ContentAutomationPolicy {
  private cached?: {
    readVersion: string
    configurationVersion: string
    enabled: boolean
    config: RuleSet | null
    sources: Source[]
    fields: Set<string>
    contexts: Map<string, RuleInput | null>
  }
  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly contextStore: () => ContextStore,
  ) {}

  private snapshot() {
    const owner = this.ownerId()
    const store = this.contextStore()
    const schedule = store.schedule.snapshot()
    // 总计划不在旧阅读版本表中，必须显式纳入缓存键，暂停立即撤销授权。
    const version = `${readRevision(this.db, owner)}:${schedule.revision}`
    if (this.cached?.readVersion === version) return this.cached
    const active = owner ? store.automation.effective() : { releaseVersion: null, config: null }
    const sources = owner ? store.sources() : []
    const config = active.config
    const fields = new Set(
      config?.rules
        .filter((rule) => rule.enabled)
        .flatMap(conditions)
        .map((condition) => condition.field) ?? [],
    )
    // 普通条目和队列写入不应使全部候选重排；只跟踪规则、开关和真实来源元数据。
    const configurationVersion = createHash("sha256")
      .update(
        JSON.stringify([
          owner,
          active.releaseVersion,
          schedule.revision,
          sources,
          owner ? store.subscriptionTags.sourceTagBindings() : null,
        ]),
      )
      .digest("hex")
    this.cached = {
      readVersion: version,
      configurationVersion,
      enabled: !!owner && schedule.config?.enabled === true,
      config,
      sources,
      fields,
      contexts: new Map(),
    }
    return this.cached
  }

  queueVersion() {
    return this.snapshot().configurationVersion
  }
  version() {
    const snapshot = this.snapshot()
    // 文章级条件需要即时响应读态等变化；纯分类规则无需因旧正文写入重扫新索引。
    return [...snapshot.fields].some((field) => !sourceFields.has(field))
      ? `${snapshot.configurationVersion}:${snapshot.readVersion}`
      : snapshot.configurationVersion
  }

  private context(entry: ContentTagEntry): RuleInput | null {
    const snapshot = this.snapshot()
    const key = JSON.stringify(entry)
    if (snapshot.contexts.has(key)) return snapshot.contexts.get(key)!
    const source = snapshot.sources.find((source) => source.key === entry.sourceKey)
    // 直接打开隐藏订阅或命中候选索引时，也要执行相同的来源限制。
    if (
      !source ||
      source.hideFromTimeline ||
      source.origin === "generated" ||
      source.key.startsWith("generated:")
    )
      return null
    const needsMetadata =
      source.kind === "list" ||
      [...snapshot.fields].some((field) =>
        [
          "entry_author",
          "language",
          "status",
          "updated_at",
          "entry_media_length",
          "entry_attachments_duration",
        ].includes(field),
      )
    // 只有文章级规则缺少元数据时才定点读取，普通分类判断不解析整篇缓存 JSON。
    const row = needsMetadata
      ? this.db
          .prepare(
            `SELECT json_extract(body,'$.author') AS author,
      json_extract(body,'$.language') AS language,json_extract(body,'$.collected') AS collected,
      json_extract(body,'$.feedId') AS feedId,json_extract(body,'$.feedKind') AS feedKind,
      json_extract(body,'$.mediaLength') AS mediaLength,json_extract(body,'$.attachmentsDuration') AS attachmentsDuration,
      json_extract(body,'$.updatedAt') AS updatedAt FROM entries WHERE source_key=? AND id=?`,
          )
          .get(entry.sourceKey, entry.id)
      : undefined
    const metadata = row
      ? {
          author: row.author === null ? null : String(row.author),
          language: row.language === null ? null : String(row.language),
          collected: row.collected === null ? null : row.collected === 1,
          feedId: row.feedId === null ? undefined : String(row.feedId),
          feedKind: row.feedKind as SourceEntry["feedKind"],
          mediaLength: row.mediaLength === null ? null : Number(row.mediaLength),
          attachmentsDuration:
            row.attachmentsDuration === null ? null : Number(row.attachmentsDuration),
          updatedAt: row.updatedAt === null ? undefined : String(row.updatedAt),
        }
      : {}
    let text = entry.content ? sourceText(entry.content) : null
    let complete = false
    if (
      [...snapshot.fields].some((field) =>
        ["entry_content", "content_completeness", "visible_length"].includes(field),
      )
    ) {
      const material = this.db
        .prepare(
          "SELECT json_extract(body,'$.content') AS content,json_extract(body,'$.originalContent') AS original FROM entries WHERE source_key=? AND id=?",
        )
        .get(entry.sourceKey, entry.id)
      if (material?.content || material?.original) {
        text = sourceText(String(material.original || material.content))
        complete = true
      }
    }
    const store = this.contextStore()
    const context = processingRuleInput(
      {
        sourceSync: store.sourceSync,
        subscriptionTags: store.subscriptionTags,
        sources: () => snapshot.sources,
      },
      entry.sourceKey,
      { ...metadata, ...entry, content: entry.content ?? null },
      text,
      complete,
    )
    // 分类移动以当前订阅清单为准，不能沿用较早同步的分类快照继续处理。
    context.view = source.view
    context.category = source.category
    context.category_ref = source.category ? { view: source.view, name: source.category } : null
    if (snapshot.contexts.size >= 512) snapshot.contexts.clear()
    snapshot.contexts.set(key, context)
    return context
  }

  private actions(operation: ContentOperation, ignorePause: boolean) {
    const snapshot = this.snapshot()
    if (!ignorePause && !snapshot.enabled) return []
    return (
      snapshot.config?.rules.flatMap((rule) =>
        rule.enabled
          ? rule.actions.flatMap((action) =>
              action.type === actionType[operation] &&
              "engine" in action &&
              action.engine === "content"
                ? [{ rule, action: action as ContentAction }]
                : [],
            )
          : [],
      ) ?? []
    )
  }

  private matches(operation: ContentOperation, entry: ContentTagEntry, ignorePause: boolean) {
    const context = this.context(entry)
    return (
      !!context &&
      this.actions(operation, ignorePause).some(
        ({ rule }) => matchConditions(rule.when, context).state === "match",
      )
    )
  }
  allows(operation: ContentOperation, entry: ContentTagEntry) {
    return this.matches(operation, entry, false)
  }
  allowsPublished(operation: ContentOperation, entry: ContentTagEntry) {
    return this.matches(operation, entry, true)
  }
  allowsTagging(entry: ContentTagEntry) {
    if (this.allows("tags", entry)) return true
    const context = this.context(entry)
    // 经授权的去重/综述可以准备内部候选标签；标签的显示仍严格走标签规则。
    return (
      !!context &&
      (["dedupe", "stories"] as const).some((operation) =>
        this.actions(operation, false).some(
          ({ rule, action }) =>
            matchConditions(rule.when, context).state === "match" ||
            (action.type !== "ai_classify" &&
              matchConditions(action.scope, context).state === "match"),
        ),
      )
    )
  }

  private group(
    operation: ContentGroupOperation,
    entries: readonly ContentTagEntry[],
    ignorePause: boolean,
    trigger?: ContentTagEntry,
  ) {
    if (entries.length < 2) return false
    const contexts = entries.map((entry) => this.context(entry))
    if (contexts.some((context) => !context)) return false
    return this.actions(operation, ignorePause).some(({ rule, action }) => {
      if (action.type === "ai_classify") return false
      return entries.some(
        (entry, index) =>
          (!trigger || (trigger.id === entry.id && trigger.sourceKey === entry.sourceKey)) &&
          matchConditions(rule.when, contexts[index]!).state === "match" &&
          contexts.every(
            (context, other) =>
              other === index || matchConditions(action.scope, context!).state === "match",
          ),
      )
    })
  }
  private storyRule(entries: readonly ContentTagEntry[]) {
    const contexts = entries.map((entry) => this.context(entry))
    return this.actions("stories", true)
      .sort((left, right) => left.rule.order - right.rule.order)
      .find(
        ({ rule, action }) =>
          action.type === "ai_aggregate" &&
          contexts.every(Boolean) &&
          contexts.some(
            (context, index) =>
              matchConditions(rule.when, context!).state === "match" &&
              contexts.every(
                (candidate, other) =>
                  index === other || matchConditions(action.scope, candidate!).state === "match",
              ),
          ),
      )
  }
  storyInstructions(entries: readonly ContentTagEntry[], update: boolean) {
    const selected = this.storyRule(entries)
    if (selected?.action.type !== "ai_aggregate") return ""
    const prompt = update
      ? selected.action.updatePrompt || selected.action.createPrompt
      : selected.action.createPrompt
    return [this.snapshot().config?.global.markdown ?? "", prompt].filter(Boolean).join("\n\n")
  }
  storyInstructionVersion(entries: readonly ContentTagEntry[]) {
    const selected = this.storyRule(entries)
    if (selected?.action.type !== "ai_aggregate") return ""
    return createHash("sha256")
      .update(
        JSON.stringify([
          this.snapshot().config?.global.markdown ?? "",
          selected.action.createPrompt,
          selected.action.updatePrompt,
        ]),
      )
      .digest("hex")
  }

  allowsPair(operation: ContentGroupOperation, left: ContentTagEntry, right: ContentTagEntry) {
    return this.group(operation, [left, right], false)
  }
  allowsGroup(operation: ContentGroupOperation, entries: readonly ContentTagEntry[]) {
    return this.group(operation, entries, false)
  }
  allowsPublishedGroup(operation: ContentGroupOperation, entries: readonly ContentTagEntry[]) {
    return this.group(operation, entries, true)
  }
  canHide(
    operation: ContentGroupOperation,
    entry: ContentTagEntry,
    entries: readonly ContentTagEntry[],
  ) {
    return this.group(operation, entries, false, entry)
  }
}

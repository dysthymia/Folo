import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { AutomationRule, RuleInput, RuleSet } from "@follow/information-core"
import { matchConditions } from "@follow/information-core"

import { contentIdentity } from "./content-identity"
import type { ContentTagEntry } from "./content-tags"
import type { Source, SourceEntry } from "./folo"
import { readRevision } from "./processing-cache-revision"
import { processingRuleInput } from "./processing-context"
import { sourceText } from "./service"
import type { Store } from "./store"

export type ContentOperation = "tags" | "dedupe" | "stories" | "roundups"
export type ContentGroupOperation = Exclude<ContentOperation, "tags">
type ReadingGroupOperation = "dedupe" | "stories"
export type ReadingGroupRules = {
  allowsPair(op: ReadingGroupOperation, left: ContentTagEntry, right: ContentTagEntry): boolean
  allowsGroup(op: ReadingGroupOperation, entries: readonly ContentTagEntry[]): boolean
  allowsPublishedGroup(op: ReadingGroupOperation, entries: readonly ContentTagEntry[]): boolean
  canHide(
    op: ReadingGroupOperation,
    entry: ContentTagEntry,
    entries: readonly ContentTagEntry[],
  ): boolean
  canCollapseSameOriginal?(entry: ContentTagEntry, keeper: ContentTagEntry): boolean
}

// 运行授权、候选范围与历史阅读分开；标签不能扩大规则允许的操作。
export interface ContentAutomationPolicy {
  version(): string
  readingSnapshot?(): ReadingGroupRules
  queueVersion?(): string
  dedupeQueueVersion?(): string
  previousDedupeQueueVersion?(): string
  dedupeLegacyQueueVersion?(): string | undefined
  dedupeRoleVersion?(): string
  sameOriginalRoleVersion?(): string
  operationEnabled?(operation: ContentOperation): boolean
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
  canCollapseSameOriginal?(entry: ContentTagEntry, keeper: ContentTagEntry): boolean
}

type ContextStore = Pick<
  Store,
  "sources" | "sourceSync" | "subscriptionTags" | "automation" | "schedule"
>
type ContentAction = Extract<
  AutomationRule["actions"][number],
  { type: "ai_classify" | "ai_dedupe" | "ai_aggregate" | "group_entries" }
>
const actionType = {
  tags: "ai_classify",
  dedupe: "ai_dedupe",
  stories: "ai_aggregate",
  roundups: "group_entries",
} as const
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
    ...rule.actions.flatMap((action) => ("scope" in action ? [action.scope] : [])),
  ].flatMap((set) => ("anyOf" in set ? set.anyOf.flatMap((group) => group.allOf) : []))

/** 当前已发布规则是唯一运行授权；草稿、未知条件和候选范围均不能扩大触发范围。 */
export class RuleContentAutomationPolicy implements ContentAutomationPolicy {
  private cached?: {
    readVersion: string
    configurationVersion: string
    contentQueueVersion: string
    dedupeConfigurationVersion: string
    categoryDedupeVersion: string
    previousCategoryDedupeVersion: string
    readingPolicyVersion: string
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
    const schedule = store.schedule.activation()
    // 总计划不在旧阅读版本表中，必须显式纳入缓存键，暂停立即撤销授权。
    const version = `${readRevision(this.db, owner)}:${schedule.revision}`
    if (this.cached?.readVersion === version) return this.cached
    const active = owner ? store.automation.effective() : { releaseVersion: null, config: null }
    const sources = owner ? store.sources() : []
    const config = active.config?.ownerId === owner ? active.config : null
    const fields = new Set(
      config?.rules
        .filter((rule) => rule.enabled)
        .flatMap(conditions)
        .map((condition) => condition.field) ?? [],
    )
    // 普通条目和队列写入不应使全部候选重排；只跟踪规则、开关和真实来源元数据。
    const bindings = owner ? store.subscriptionTags.sourceTagBindings() : null
    const configurationHash = (sourceProjection: unknown) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            owner,
            active.releaseVersion,
            schedule.revision,
            sourceProjection,
            bindings,
          ]),
        )
        .digest("hex")
    const configurationVersion = configurationHash(sources)
    const rules = (config?.rules ?? []).flatMap((rule) =>
      rule.enabled
        ? rule.actions.flatMap((action) =>
            "engine" in action && action.engine === "content" ? [{ when: rule.when, action }] : [],
          )
        : [],
    )
    const dedupeRules = rules.filter(({ action }) => action.type === "ai_dedupe")
    const eligibilityHash = (rules: unknown[], sourceProjection: unknown) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            owner,
            schedule.enabled,
            [...new Set(rules.map((rule) => JSON.stringify(rule)))].sort(),
            sourceProjection,
            bindings,
          ]),
        )
        .digest("hex")
    // 按分类去重只依赖来源身份、可见性和分类。保留标题供重复组预览显示。
    // 其他范围继续使用完整的来源快照，包括网址、平台和订阅标签。
    const categorySources = sources.map((source) => [
      source.key,
      source.kind,
      source.id,
      source.title,
      source.view,
      source.category,
      source.hideFromTimeline,
      source.origin,
    ])
    // List 成员增减会改变同一条原文的资格，即使订阅清单和已发布规则都保持原值。
    const contextVersion = [...fields].some((field) => !sourceFields.has(field))
      ? `${configurationVersion}:${version}`
      : configurationVersion
    const readingPolicyVersion = fields.has("list_id")
      ? JSON.stringify([
          contextVersion,
          store.sourceSync.listMemberships().map(({ listKey, revision }) => [listKey, revision]),
        ])
      : contextVersion
    this.cached = {
      readVersion: version,
      configurationVersion,
      // 名称、发布序号、排序及其它动作与候选资格无关，保留游标和队列代次。
      contentQueueVersion: eligibilityHash(rules, sources),
      dedupeConfigurationVersion: eligibilityHash(dedupeRules, sources),
      categoryDedupeVersion: eligibilityHash(dedupeRules, categorySources),
      previousCategoryDedupeVersion: configurationHash(categorySources),
      readingPolicyVersion,
      enabled: !!owner && schedule.enabled,
      config,
      sources,
      fields,
      contexts: new Map(),
    }
    return this.cached
  }

  queueVersion() {
    return this.snapshot().contentQueueVersion
  }
  dedupeQueueVersion() {
    const snapshot = this.snapshot()
    if (this.categoryOnlyDedupe(snapshot)) return snapshot.categoryDedupeVersion
    return this.dedupeWithListVersion(snapshot, snapshot.dedupeConfigurationVersion)
  }
  previousDedupeQueueVersion() {
    const snapshot = this.snapshot()
    return this.categoryOnlyDedupe(snapshot, true)
      ? snapshot.previousCategoryDedupeVersion
      : this.dedupeWithListVersion(snapshot, snapshot.configurationVersion, true)
  }
  private dedupeWithListVersion(
    snapshot: ReturnType<RuleContentAutomationPolicy["snapshot"]>,
    base: string,
    previous = false,
  ) {
    const listScoped = this.dedupeConditions(snapshot, previous).some(
      (condition) => condition.field === "list_id",
    )
    return listScoped
      ? JSON.stringify([
          base,
          this.contextStore()
            .sourceSync.listMemberships()
            .map(({ listKey, revision }) => [listKey, revision]),
        ])
      : base
  }
  private dedupeConditions(
    snapshot: ReturnType<RuleContentAutomationPolicy["snapshot"]>,
    previous: boolean,
  ) {
    return this.actions("dedupe", true, snapshot).flatMap(({ rule, action }) =>
      previous
        ? conditions(rule)
        : [rule.when, ...(action.type === "ai_dedupe" ? [action.scope] : [])].flatMap((set) =>
            "anyOf" in set ? set.anyOf.flatMap((group) => group.allOf) : [],
          ),
    )
  }
  private categoryOnlyDedupe(snapshot = this.snapshot(), previous = false) {
    const fields = this.dedupeConditions(snapshot, previous).map((condition) => condition.field)
    return fields.every((field) => ["category", "category_ref", "view"].includes(field))
  }
  dedupeLegacyQueueVersion() {
    const snapshot = this.snapshot()
    return this.categoryOnlyDedupe(snapshot, true) ? snapshot.configurationVersion : undefined
  }
  dedupeRoleVersion() {
    const snapshot = this.snapshot()
    // 仅确认不受文章元数据或 List 成员变动影响的分类条件时复用角色。
    // 其他条件继续沿用旧的保守失效逻辑。
    return this.categoryOnlyDedupe(snapshot)
      ? snapshot.categoryDedupeVersion
      : snapshot.readingPolicyVersion
  }

  sameOriginalRoleVersion() {
    const snapshot = this.snapshot()
    const fields = (["dedupe", "roundups"] as const).flatMap((operation) =>
      this.actions(operation, true, snapshot).flatMap(({ rule }) =>
        conditions(rule).map(({ field }) => field),
      ),
    )
    return fields.some((field) => field === "list_id" || !sourceFields.has(field))
      ? snapshot.readingPolicyVersion
      : snapshot.configurationVersion
  }
  version() {
    return this.snapshot().readingPolicyVersion
  }

  private context(entry: ContentTagEntry, snapshot = this.snapshot()): RuleInput | null {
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

  private actions(operation: ContentOperation, ignorePause: boolean, snapshot = this.snapshot()) {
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

  // 独立执行器按自己的已发布动作判断是否有工作，汇总规则不会唤醒 AI 综述。
  operationEnabled(operation: ContentOperation) {
    return this.actions(operation, false).length > 0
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
    // 经授权的去重、综述和汇总可以准备内部候选标签；标签的显示仍严格走标签规则。
    return (
      !!context &&
      (["dedupe", "stories", "roundups"] as const).some((operation) =>
        this.actions(operation, false).some(
          ({ rule, action }) =>
            matchConditions(rule.when, context).state === "match" ||
            (action.type !== "ai_classify" &&
              matchConditions(action.scope, context).state === "match"),
        ),
      )
    )
  }

  private roundupCache?: {
    readVersion: string
    selection: ReturnType<RuleContentAutomationPolicy["buildRoundupSelection"]>
  }

  // 同一业务版本的多次游标、详情与读态查询复用规则和订阅名索引。
  roundupSelection(rules?: readonly AutomationRule[]) {
    const snapshot = this.snapshot()
    if (!rules && this.roundupCache?.readVersion === snapshot.readVersion)
      return this.roundupCache.selection
    const selection = this.buildRoundupSelection(snapshot, rules ?? snapshot.config?.rules ?? [])
    if (!rules) this.roundupCache = { readVersion: snapshot.readVersion, selection }
    return selection
  }

  // 来源条件只需按实际 feed/list 身份取一次上下文；文章条件按本次投影的条目对象复用。
  private readingContexts(
    snapshot: NonNullable<RuleContentAutomationPolicy["cached"]>,
    fields: Set<string>,
    byEntry?: WeakMap<ContentTagEntry, RuleInput | null>,
  ) {
    const contextSnapshot = { ...snapshot, fields, contexts: new Map<string, RuleInput | null>() }
    const sourceOnly = [...fields].every((field) => sourceFields.has(field))
    const bySource = new Map<string, RuleInput | null>()
    return (entry: ContentTagEntry & Pick<SourceEntry, "feedId" | "feedKind">) => {
      // List 缺少实际来源身份时，各篇文章仍须独立查证。
      if (!sourceOnly || (entry.sourceKey.startsWith("list/") && !entry.feedId)) {
        if (!byEntry) return this.context(entry, contextSnapshot)
        if (!byEntry.has(entry)) byEntry.set(entry, this.context(entry, contextSnapshot))
        return byEntry.get(entry) ?? null
      }
      const key = JSON.stringify([entry.sourceKey, entry.feedId, entry.feedKind])
      if (!bySource.has(key)) bySource.set(key, this.context(entry, contextSnapshot))
      return bySource.get(key) ?? null
    }
  }

  // 一次投影固定规则和来源快照，先验证同一动作的触发与候选，再由调用方合并同一原文。
  private buildRoundupSelection(
    snapshot: NonNullable<RuleContentAutomationPolicy["cached"]>,
    rules: readonly AutomationRule[],
  ) {
    const actions = rules.flatMap((rule) =>
      rule.enabled
        ? rule.actions.flatMap((action) =>
            action.type === "group_entries" && action.engine === "content"
              ? [{ rule, action }]
              : [],
          )
        : [],
    )
    const fields = new Set<string>(
      actions.flatMap(({ rule, action }) =>
        [rule.when, action.scope].flatMap((set) =>
          "anyOf" in set
            ? set.anyOf.flatMap((group) => group.allOf.map((condition) => condition.field))
            : [],
        ),
      ),
    )
    const sourceTitles = new Map(snapshot.sources.map((source) => [source.key, source.title]))
    const listVersion = fields.has("list_id")
      ? JSON.stringify(
          this.contextStore()
            .sourceSync.listMemberships()
            .map((list) => [list.listKey, list.revision]),
        )
      : ""
    const contextFor = this.readingContexts(snapshot, fields)
    return {
      // 合并已核实的同义主题时，暂停的规则也需要保留旧卡片链接。
      ruleIds: rules
        .filter((rule) => rule.actions.some((action) => action.type === "group_entries"))
        .map((rule) => rule.id),
      enabled: actions.length > 0,
      running: snapshot.enabled,
      readsContent: ["entry_content", "content_completeness", "visible_length"].some((field) =>
        fields.has(field),
      ),
      version: `${snapshot.configurationVersion}:${listVersion}`,
      sourceTitles,
      select: <T extends ContentTagEntry>(
        entries: readonly T[],
        readFor: (entry: T, ruleKey: string) => boolean | undefined,
      ) => {
        const contexts = entries.map(contextFor)
        return actions.flatMap(({ rule, action }) => {
          const triggers: T[] = []
          const candidates: T[] = []
          let hasCandidate = false
          for (const [i, context] of contexts.entries()) {
            const read = readFor(entries[i]!, rule.id)
            if (!context || read === undefined) continue
            // 隐藏后的自动标读不能撤销原分组；仅在同一规则、标签和材料版本下还原入组读态。
            const matched = context.read === read ? context : { ...context, read }
            const matchesScope = matchConditions(action.scope, matched).state === "match"
            if (matchesScope) hasCandidate = true
            if (matchConditions(rule.when, matched).state === "match") triggers.push(entries[i]!)
            else if (matchesScope) candidates.push(entries[i]!)
          }
          // 每个触发与同规则的候选配对。相同主题只保存一次共同候选，避免按触发数重复生成卡片。
          return hasCandidate && triggers.length
            ? [{ key: rule.id, entries: [...triggers, ...candidates] }]
            : []
        })
      },
    }
  }

  private group(
    operation: ContentGroupOperation,
    entries: readonly ContentTagEntry[],
    ignorePause: boolean,
    trigger?: ContentTagEntry,
    snapshot = this.snapshot(),
    contextFor = (entry: ContentTagEntry) => this.context(entry, snapshot),
  ) {
    if (entries.length < 2) return false
    const contexts = entries.map(contextFor)
    if (contexts.some((context) => !context)) return false
    return this.actions(operation, ignorePause, snapshot).some(({ rule, action }) => {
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

  // 一次同步列表读取只获取一次规则和开关；下一次读取重新核对账号、规则与暂停状态。
  readingSnapshot(): ReadingGroupRules {
    const snapshot = this.snapshot()
    const lookups = new Map<ContentGroupOperation, ReturnType<typeof this.readingContexts>>()
    const lookup = (op: ContentGroupOperation) => {
      let lookup = lookups.get(op)
      if (!lookup) {
        const fields = this.actions(op, true, snapshot)
          .flatMap(({ rule }) => conditions(rule))
          .map((condition) => condition.field)
        lookup = this.readingContexts(snapshot, new Set(fields), new WeakMap())
        lookups.set(op, lookup)
      }
      return lookup
    }
    return {
      allowsPair: (op, left, right) =>
        this.group(op, [left, right], false, undefined, snapshot, lookup(op)),
      allowsGroup: (op, entries) => this.group(op, entries, false, undefined, snapshot, lookup(op)),
      allowsPublishedGroup: (op, entries) =>
        this.group(op, entries, true, undefined, snapshot, lookup(op)),
      canHide: (op, entry, entries) => this.group(op, entries, false, entry, snapshot, lookup(op)),
      // 两份订阅记录指向同一原帖时，汇总范围也允许在阅读列表折叠镜像。
      // 这里仍需被折叠的来源命中触发条件，代表篇匹配同一规则的候选范围。
      canCollapseSameOriginal: (entry, keeper) =>
        (["dedupe", "roundups"] as const).some((op) =>
          this.group(op, [entry, keeper], false, entry, snapshot, lookup(op)),
        ),
    }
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
    // 汇总的实际隐藏清单来自同规则下的有效成员关系；候选与触发均可由卡片替代。
    if (operation === "roundups") {
      const selection = this.roundupSelection()
      return (
        selection.running &&
        selection
          .select(entries, (item) => item.read ?? undefined)
          .some(
            (group) =>
              new Set(group.entries.map((item) => item.id)).size > 1 &&
              new Set(group.entries.map(contentIdentity)).size > 1 &&
              group.entries.some(
                (item) => item.id === entry.id && item.sourceKey === entry.sourceKey,
              ),
          )
      )
    }
    return this.group(operation, entries, false, entry)
  }
}

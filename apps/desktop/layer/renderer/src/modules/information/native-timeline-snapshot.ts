import type { GeneratedReaderItem } from "./generated-feed-client"
import { generatedItemKey, isContentRoundup } from "./generated-feed-identity"
import type { TimelineSortOrder } from "./native-timeline-items"
import { sortTimelineItems, timelinePosition } from "./native-timeline-items"

type StoryItem = Extract<GeneratedReaderItem, { kind: "story" }>
type OriginalItem = Extract<GeneratedReaderItem, { kind: "entry" }>
type PublicationCoverage = {
  storyId: string
  revision: number
  itemId: string
  sourceKey: string
}

export type TimelineFrame = {
  items: GeneratedReaderItem[]
  inventory: OriginalItem[]
  originalEnd: number
  storyEnd: number
}

// 按现有身份原位更新读态和收藏，避免读态写入触发排序或分页。
export function syncTimelineStates(
  frame: TimelineFrame,
  states: ReadonlyMap<
    string,
    Partial<Pick<GeneratedReaderItem, "read" | "collected" | "collectedAt">>
  >,
): TimelineFrame {
  let changed = false
  const items = frame.items.map((item) => {
    const state = states.get(generatedItemKey(item))
    if (
      !state ||
      Object.entries(state).every(([key, value]) => item[key as keyof typeof item] === value)
    )
      return item
    changed = true
    return { ...item, ...state }
  })
  return changed ? { ...frame, items } : frame
}

// 只有真正推进的流才能扩大覆盖范围；另一流原先缓冲的条目可以随之释放。
export function appendTimelineFrame(
  frame: TimelineFrame,
  live: TimelineFrame,
  stories: StoryItem[],
  sortOrder: TimelineSortOrder,
  originalAdvanced: boolean,
  storyAdvanced: boolean,
): TimelineFrame {
  const originalEnd = originalAdvanced
    ? Math.max(frame.originalEnd, live.originalEnd)
    : frame.originalEnd
  const storyEnd = storyAdvanced ? Math.max(frame.storyEnd, live.storyEnd) : frame.storyEnd
  const previousEnd = Math.min(frame.originalEnd, frame.storyEnd)
  const end = Math.min(originalEnd, storyEnd)
  const knownStories = new Set(
    frame.items.flatMap((item) => (item.kind === "story" ? [item.storyId] : [])),
  )
  const added = stories.filter((item) => {
    const position = timelinePosition(item.publishedAt, sortOrder)
    if (knownStories.has(item.storyId) || !(position >= previousEnd && position <= end))
      return false
    knownStories.add(item.storyId)
    return true
  })
  const storedIds = new Set(frame.inventory.map((item) => item.id))
  // 原文以官方页尾为准；综述替换或者原文隐藏都不会让后台头条混入翻页结果。
  const extra = originalAdvanced
    ? live.inventory.filter((item) => {
        const position = timelinePosition(item.publishedAt, sortOrder)
        if (storedIds.has(item.id) || !(position >= frame.originalEnd && position <= originalEnd))
          return false
        storedIds.add(item.id)
        return true
      })
    : []
  return {
    items: [...frame.items, ...added],
    inventory: [...frame.inventory, ...extra],
    originalEnd,
    storyEnd,
  }
}

// 发布接口已按阅读范围收窄覆盖。List/Feed 镜像的官方条目 ID 相同，其他来源仍要求精确匹配。
function coverageEntryKey(
  coverage: PublicationCoverage,
  originals: ReadonlyMap<string, OriginalItem> | undefined,
): string {
  const original = originals?.get(coverage.itemId)
  if (original && isContentRoundup(coverage.storyId)) {
    const projectedSource = original.sourceKey
    const publicationSource = coverage.sourceKey
    if (
      (projectedSource.startsWith("feed/") && publicationSource.startsWith("list/")) ||
      (projectedSource.startsWith("list/") && publicationSource.startsWith("feed/"))
    )
      return generatedItemKey(original)
  }
  return `entry:${coverage.sourceKey}:${coverage.itemId}`
}

// 汇总按当前可达的修订折叠；未读视图已读卡片的覆盖也算作可达。
export function coveredTimelineEntryKeys(
  coverage: ReadonlyArray<PublicationCoverage>,
  coveringStories: ReadonlyArray<StoryItem> = [],
  originals?: ReadonlyMap<string, OriginalItem>,
): Set<string> {
  const revisions = new Map(coveringStories.map((item) => [item.storyId, item.revision]))
  return new Set(
    coverage
      .filter(
        (item) => !isContentRoundup(item.storyId) || revisions.get(item.storyId) === item.revision,
      )
      .map((item) => coverageEntryKey(item, originals)),
  )
}

// 只提示尚未接纳的新原文；覆盖、去重和已发布的修订可直接应用。
export function timelineHasUpdates(
  frame: TimelineFrame,
  originals: TimelineFrame["inventory"],
  coverage: ReadonlyArray<PublicationCoverage>,
  readRoundupsInRange: ReadonlyArray<StoryItem>,
): boolean {
  const known = new Set(frame.inventory.map((item) => item.id))
  const covered = coveredTimelineEntryKeys(
    coverage,
    [...readRoundupsInRange, ...frame.items.filter((item) => item.kind === "story")],
    new Map(originals.map((item) => [item.id, item])),
  )
  return originals.some((item) => !known.has(item.id) && !covered.has(generatedItemKey(item)))
}

/** 固定原文库存，持续应用其处理结果；无关新文章及其新综述不混入当前列表。 */
export function applyTimelineProcessing(
  frame: TimelineFrame,
  {
    stories,
    coverage,
    readRoundupsInRange,
    authoritative,
    isEntryHidden,
    sortOrder,
    canAddStory,
  }: {
    stories: StoryItem[]
    coverage: ReadonlyArray<PublicationCoverage>
    readRoundupsInRange: ReadonlyArray<StoryItem>
    authoritative: boolean
    isEntryHidden: (id: string) => boolean
    sortOrder: TimelineSortOrder
    canAddStory: (item: StoryItem) => boolean
  },
): TimelineFrame {
  const end = Math.min(frame.originalEnd, frame.storyEnd)
  const isCoveredByPages = (item: GeneratedReaderItem) =>
    timelinePosition(item.publishedAt, sortOrder) <= end
  const known = new Set(frame.inventory.map(generatedItemKey))
  const originalsById = new Map(frame.inventory.map((item) => [item.id, item]))
  const existing = new Map(frame.items.map((item) => [generatedItemKey(item), item]))
  const existingStories = new Set(
    frame.items.flatMap((item) => (item.kind === "story" ? [item.storyId] : [])),
  )
  const relatedStories = new Set(
    coverage
      .filter((item) => known.has(coverageEntryKey(item, originalsById)))
      .map((item) => item.storyId),
  )
  const latest = new Map(stories.map((item) => [item.storyId, item]))
  const retained = frame.items.flatMap((item): StoryItem[] => {
    if (item.kind !== "story") return []
    const updated = latest.get(item.storyId)
    // 同一综述的修订原位更新；发布时间沿用冻结页记载的位置。
    if (updated)
      return [
        updated.publishedAt === item.publishedAt
          ? updated
          : { ...updated, publishedAt: item.publishedAt },
      ]
    // 生效规则解绑、失去原文资格时，发布库存有权撤回冻结的汇总或综述。
    return authoritative && (item.storyId.startsWith("cts_") || isContentRoundup(item.storyId))
      ? []
      : [item]
  })
  const added = stories.filter(
    (item) =>
      !existingStories.has(item.storyId) &&
      relatedStories.has(item.storyId) &&
      canAddStory(item) &&
      isCoveredByPages(item),
  )
  const visibleStories = [...retained, ...added]
  const covered = coveredTimelineEntryKeys(
    coverage,
    [...readRoundupsInRange, ...visibleStories],
    originalsById,
  )
  // 恢复原文时仍受共同页尾限制，库存中的缓冲行等另一流推进后再展示。
  const originals = frame.inventory
    .filter(
      (item) =>
        isCoveredByPages(item) && !isEntryHidden(item.id) && !covered.has(generatedItemKey(item)),
    )
    .map((item) => existing.get(generatedItemKey(item)) ?? item)
  const items = sortTimelineItems([...visibleStories, ...originals], sortOrder)
  return items.length === frame.items.length &&
    items.every((item, index) => item === frame.items[index])
    ? frame
    : { ...frame, items }
}

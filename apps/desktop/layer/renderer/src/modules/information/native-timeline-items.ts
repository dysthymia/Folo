import type { GeneratedFeedQuery, GeneratedReaderItem } from "./generated-feed-client"

type OriginalItem = Extract<GeneratedReaderItem, { kind: "entry" }>
type StoryItem = Extract<GeneratedReaderItem, { kind: "story" }>
export type TimelineSortOrder = NonNullable<GeneratedFeedQuery["sortOrder"]>

// 统一把后续页的方向记为递增：正序的上界与倒序的下界都可用同一个区间比较。
export function timelinePosition(publishedAt: string, sortOrder: TimelineSortOrder): number {
  const time = Date.parse(publishedAt)
  return sortOrder === "asc" ? time : -time
}

export function timelineStreamEnd(
  hasNext: boolean,
  publishedAt: string | undefined,
  sortOrder: TimelineSortOrder,
): number {
  if (!hasNext) return Infinity
  const position = timelinePosition(publishedAt ?? "", sortOrder)
  // 未耗尽流没有有效页尾时，还不能证明任何时间范围已覆盖。
  return Number.isNaN(position) ? -Infinity : position
}

export function sortTimelineItems(
  items: GeneratedReaderItem[],
  sortOrder: TimelineSortOrder,
): GeneratedReaderItem[] {
  // 稳定排序保留同时间条目的源顺序，渲染身份与排序方向无关。
  return items.sort(
    (left, right) =>
      timelinePosition(left.publishedAt, sortOrder) -
      timelinePosition(right.publishedAt, sortOrder),
  )
}

/** 两个独立分页流只展示都已覆盖的时间区间，避免下一页插入已展示区间。 */
export function mergeNativeTimelineItems({
  originals,
  stories,
  originalHasNext,
  storyHasNext,
  originalBoundary,
  sortOrder = "desc",
}: {
  originals: OriginalItem[]
  stories: StoryItem[]
  originalHasNext: boolean
  storyHasNext: boolean
  originalBoundary?: string
  sortOrder?: TimelineSortOrder
}): GeneratedReaderItem[] {
  // 官方页可能全部被隐藏，但响应页尾仍能证明覆盖范围，不能用可见行是否为空代替它。
  const originalEnd = originalBoundary ?? originals.at(-1)?.publishedAt
  const end = Math.min(
    timelineStreamEnd(originalHasNext, originalEnd, sortOrder),
    timelineStreamEnd(storyHasNext, stories.at(-1)?.publishedAt, sortOrder),
  )
  const seen = new Set<string>()
  return sortTimelineItems(
    [...stories, ...originals].filter((item) => {
      // 原文身份取官方 ID；综述取 Story ID，二者即使字符串相同也不是同一对象。
      const key = item.kind === "story" ? `story:${item.storyId}` : `entry:${item.id}`
      if (seen.has(key)) return false
      seen.add(key)
      return timelinePosition(item.publishedAt, sortOrder) <= end
    }),
    sortOrder,
  )
}

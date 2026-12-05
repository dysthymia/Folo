import type { GeneratedReaderItem } from "./generated-feed-client"

// 页内稳定身份不含修订号；缓存也可复用，避免为纯身份计算初始化网络客户端。
export const generatedItemKey = (item: GeneratedReaderItem) =>
  item.kind === "story" ? `story:${item.id}` : `entry:${item.sourceKey}:${item.id}`

export const isContentRoundup = (storyId: string) => storyId.startsWith("ctr_")

// 汇总当前版本随成员变化；上一版自动标读不能覆盖新一版未读。
export const roundupReadKey = (storyId: string, revision: number | undefined) =>
  isContentRoundup(storyId) && revision !== undefined ? `story:${storyId}:${revision}` : null

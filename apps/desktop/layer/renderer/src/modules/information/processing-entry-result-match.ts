import type {
  EntryProcessingSignals,
  SemanticEntity,
  SemanticTagId,
  TagAssessment,
  XDimMatch,
} from "@follow/information-core"

export type ProcessingEntryResult = EntryProcessingSignals & {
  itemId: string
  sourceKey: string
  sourceId: string | null
  inputSeq: number
  decisionId: string
  contentVersion: string
  releaseVersion: number
  // 标签随当前决定的批量索引加载；旧服务没有此字段时保持原列表布局。
  semanticTags?: readonly SemanticTagId[]
  // 判断随批量索引同步；缺失时保留未知，不能根据展示标签推断置信度。
  semanticAssessments?: readonly TagAssessment[]
  // 具体名称与标签共用批量索引，列表渲染无需逐条查询。
  semanticEntities?: readonly SemanticEntity[]
  xDimMatches?: readonly XDimMatch[]
  xDimBodyHash?: string
  xDimOnly?: true
}

export type ProcessingEntryIdentity = Pick<
  ProcessingEntryResult,
  "itemId" | "sourceKey" | "sourceId"
>

// 状态只需证明有一个同源的已完成决定；多个清单结果不妨碍显示“已处理”。
export function hasProcessingEntry(
  entries: readonly ProcessingEntryIdentity[],
  entryId: string,
  sourceIds: readonly string[],
): boolean {
  return entries.some(
    (item) => item.itemId === entryId && !!item.sourceId && sourceIds.includes(item.sourceId),
  )
}

// 同一条目可能从多个清单进入处理服务；只接受能确定真实来源的唯一决定。
export function resolveProcessingEntryResult<T extends ProcessingEntryIdentity>(
  entries: readonly T[],
  entryId: string,
  sourceIds: readonly string[],
): T | null {
  const candidates = entries.filter(
    (item) => item.itemId === entryId && item.sourceId && sourceIds.includes(item.sourceId),
  )
  const direct = candidates.filter((item) => item.sourceKey === item.sourceId)
  if (direct.length === 1) return direct[0]!
  return candidates.length === 1 ? candidates[0]! : null
}

// 按条目和真实来源分组，避免每个列表项重复扫描完整结果。
export type ProcessingEntryLookup<T extends ProcessingEntryIdentity> = Map<string, Map<string, T[]>>

export function buildProcessingEntryLookup<T extends ProcessingEntryIdentity>(
  entries: readonly T[],
): ProcessingEntryLookup<T> {
  const lookup: ProcessingEntryLookup<T> = new Map()
  for (const entry of entries) {
    if (!entry.sourceId) continue
    let sources = lookup.get(entry.itemId)
    if (!sources) lookup.set(entry.itemId, (sources = new Map()))
    let candidates = sources.get(entry.sourceId)
    if (!candidates) sources.set(entry.sourceId, (candidates = []))
    candidates.push(entry)
  }
  return lookup
}

// 来源可能重复，去重后仍保留所有上下文，以维持唯一性判断。
export function processingEntryCandidates<T extends ProcessingEntryIdentity>(
  lookup: ProcessingEntryLookup<T>,
  entryId: string,
  sourceIds: readonly string[],
): T[] {
  const sources = lookup.get(entryId)
  if (!sources) return []
  return [...new Set(sourceIds)].flatMap((sourceId) => sources.get(sourceId) ?? [])
}

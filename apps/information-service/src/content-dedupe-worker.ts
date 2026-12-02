import type { AIConfigStore } from "./ai-config"
import type { runCodexJson } from "./codex"
import type { ContentDedupeItem, ContentDedupePair } from "./content-dedupe"
import {
  contentDedupeEvidence as evidence,
  contentDedupeNeedsFullText,
} from "./content-dedupe-evidence"
import { ContentModelDeferred } from "./content-model-backoff"
import type { FoloReader, Source, SourceEntry } from "./folo"
import { inspectMaterialContext, missingMaterialContext } from "./material-context"
import type {
  SemanticDuplicateCandidate,
  SemanticDuplicateEntry,
  SemanticDuplicateEvaluation,
} from "./semantic-dedupe"
import { evaluateSemanticDuplicateCandidates } from "./semantic-dedupe"
import { sourceText } from "./service"
import type { Store } from "./store"

function candidate(pair: ContentDedupePair): SemanticDuplicateCandidate {
  const ordered = [...pair.items].sort(
    (left, right) =>
      Number(right.entry.read) - Number(left.entry.read) ||
      Date.parse(left.entry.publishedAt) - Date.parse(right.entry.publishedAt) ||
      left.seq - right.seq,
  )
  return {
    pairKey: pair.key,
    keepEntryId: ordered[0]!.entry.id,
    testEntryId: ordered[1]!.entry.id,
    similarity: 0,
    entries: pair.items.map(evidence) as [SemanticDuplicateEntry, SemanticDuplicateEntry],
  }
}

/** 已读只作参考：等价时保留已读；未读有新增信息时不能反向隐藏已读参考。 */
export function contentDedupeReadingPolicy(
  pair: ContentDedupePair,
  result: SemanticDuplicateEvaluation,
): SemanticDuplicateEvaluation {
  const read = pair.items.find((item) => item.entry.read === true)
  const unread = pair.items.find((item) => item.entry.read === false)
  if (!result.duplicate || !read || !unread) return result
  if (result.verdict === "equivalent")
    return evidence(unread).contentComplete
      ? { ...result, keepEntryId: read.entry.id, hideEntryId: unread.entry.id }
      : {
          ...result,
          duplicate: false,
          keepEntryId: null,
          hideEntryId: null,
          reason: "未读文章的材料不完整，保留原文。",
        }
  if (result.hideEntryId === read.entry.id)
    return {
      ...result,
      duplicate: false,
      keepEntryId: null,
      hideEntryId: null,
      reason: "未读文章包含新增信息，保留原文；已读文章只作参考。",
    }
  return result
}

export async function runContentDedupeWorker(options: {
  store: Store
  aiConfig: AIConfigStore
  reader: () => Promise<FoloReader>
  runtimeDir: string
  signal: AbortSignal
  canStart?: () => boolean
  execute?: typeof runCodexJson
  evaluate?: typeof evaluateSemanticDuplicateCandidates
}) {
  const { store, signal } = options
  if (signal.aborted) return null
  store.contentDedupe.plan()
  // 暂停模型期间仍更新本地候选索引，保留尚未提交的比较。
  if (options.canStart?.() === false) return null
  const pairs = store.contentDedupe.claim()
  if (!pairs.length) return null
  const hydrated = new Map<number, ContentDedupeItem>()
  let reader: FoloReader | undefined
  try {
    for (const pair of pairs)
      for (let index = 0; index < pair.items.length; index++) {
        signal.throwIfAborted()
        const item = pair.items[index]!
        const cached = hydrated.get(item.seq)
        if (cached) {
          pair.items[index] = cached
          continue
        }
        if (
          item.materialStatus === "missing" ||
          (item.materialStatus === "ready" &&
            item.material &&
            contentDedupeNeedsFullText(item.material))
        ) {
          try {
            reader ??= await options.reader()
            const [kind, id] = item.entry.sourceKey.split("/")
            const source: Source = {
              key: item.entry.sourceKey,
              kind: kind as Source["kind"],
              id: id!,
              title: item.entry.sourceKey,
              view: 0,
              category: null,
            }
            // 定点读取官方完整材料，不写入旧处理输入，也不遍历全部订阅。
            let material: SourceEntry = await reader.detail(
              source,
              { ...item.entry, content: null },
              { signal, includeLinkedMaterials: false },
            )
            if (
              kind !== "inbox" &&
              (!sourceText(material.content ?? "") ||
                contentDedupeNeedsFullText(material) ||
                missingMaterialContext(material).includes("text"))
            )
              material.content = await reader.readability(material.id)
            material = await reader.hydrateLinkedMaterials(material, signal)
            const inspection = inspectMaterialContext(material)
            if (Object.keys(inspection.verified).length)
              material.context = { ...material.context, ...inspection.verified }
            store.contentDedupe.saveMaterial(
              item,
              contentDedupeNeedsFullText(material) ? null : material,
            )
          } catch {
            store.contentDedupe.saveMaterial(item, null)
          }
        }
        hydrated.set(item.seq, item)
      }
    // 抓取正文期间规则也可能变化，模型发送前重新核对，范围外任务保留待后续重评。
    const permittedPairs = pairs.filter((pair) => {
      if (store.contentDedupe.permitted(pair)) return true
      store.contentDedupe.defer(pair)
      return false
    })
    const candidates = permittedPairs.map(candidate)
    const paid: SemanticDuplicateCandidate[] = []
    const paidPairs: ContentDedupePair[] = []
    const sent = new Set<string>()
    let characters = 0
    for (const [index, comparison] of candidates.entries()) {
      const pair = permittedPairs[index]!
      const [left, right] = comparison.entries
      // 只有双方完整且正文逐字一致才走零模型调用路径；标题或URL相同不够。
      if (left.contentComplete && right.contentComplete && left.content === right.content) {
        store.contentDedupe.finish(
          pair,
          contentDedupeReadingPolicy(pair, {
            pairKey: pair.key,
            duplicate: true,
            confidence: 1,
            status: "decided",
            verdict: "equivalent",
            keepEntryId: comparison.keepEntryId,
            hideEntryId: comparison.testEntryId,
            reason: "候选文章的完整正文一致。",
          }),
        )
        continue
      }
      if (
        !(left.contentComplete || left.textContentComplete) ||
        !(right.contentComplete || right.textContentComplete) ||
        !(left.contentComplete || right.contentComplete)
      ) {
        store.contentDedupe.finish(pair, {
          pairKey: pair.key,
          duplicate: false,
          confidence: 0,
          status: "incomplete",
          keepEntryId: null,
          hideEntryId: null,
          reason: "完整材料不足，保留原文。",
        })
        continue
      }
      const extra = comparison.entries
        .filter((entry) => !sent.has(entry.itemId))
        .reduce((sum, entry) => sum + (entry.content?.length ?? 0), 0)
      // 未发送的候选留给后续批次，单次全文总量有上限，不能截断正文后继续判重。
      if (characters + extra > 120_000 && paid.length) {
        store.contentDedupe.defer(pair)
        continue
      }
      characters += extra
      for (const entry of comparison.entries) sent.add(entry.itemId)
      paid.push(comparison)
      paidPairs.push(pair)
    }
    let modelPairs = 0
    if (paid.length) {
      const original = await options.aiConfig.read()
      const config = { ...original, reasoningEffort: "low" as const }
      const execution = await options.aiConfig.execution(original)
      const allowed = paidPairs.map((pair) => store.contentDedupe.permitted(pair))
      for (const [index, pair] of paidPairs.entries())
        if (!allowed[index]) store.contentDedupe.defer(pair)
      const currentPaid = paid.filter((_, index) => allowed[index])
      if (!currentPaid.length) return { processed: pairs.length, modelPairs: 0 }
      modelPairs = currentPaid.length
      const evaluate = options.evaluate ?? evaluateSemanticDuplicateCandidates
      const evaluationOptions = {
        requireAllResults: true,
        factIdentity: "entry-id" as const,
        concurrencyLimit: 5,
        aiConfig: config,
        runtimeDir: options.runtimeDir,
        signal,
        qianwen: execution,
        execute: options.execute,
      }
      const response = await evaluate({ ...evaluationOptions, candidates: currentPaid })
      const review: Array<{
        pair: ContentDedupePair
        candidate: SemanticDuplicateCandidate
        initial: SemanticDuplicateEvaluation
      }> = []
      const resultFor = (pair: ContentDedupePair, evaluations: SemanticDuplicateEvaluation[]) => {
        const matches = evaluations.filter((result) => result.pairKey === pair.key)
        return matches.length === 1 ? contentDedupeReadingPolicy(pair, matches[0]!) : null
      }
      for (const [index, pair] of paidPairs.entries()) {
        if (!allowed[index]) continue
        const result = resultFor(pair, response.evaluations)
        if (result?.status === "invalid_result" && result.reviewableConflict) {
          review.push({ pair, candidate: paid[index]!, initial: result })
        } else {
          store.contentDedupe.finish(pair, result)
        }
      }
      store.contentDedupe.recordRun(currentPaid.length, "completed", response)
      // 只补判身份或证据冲突的候选，复用已获取正文，补判仍冲突时按无效结论保存。
      const reviewing = review.filter((job) => {
        if (!signal.aborted && store.contentDedupe.permitted(job.pair)) return true
        store.contentDedupe.finish(job.pair, job.initial)
        return false
      })
      if (reviewing.length) {
        modelPairs += reviewing.length
        try {
          const reviewed = await evaluate({
            ...evaluationOptions,
            candidates: reviewing.map((job) => job.candidate),
            review: true,
          })
          for (const job of reviewing) {
            const result = resultFor(job.pair, reviewed.evaluations)
            store.contentDedupe.finish(job.pair, result ?? job.initial)
          }
          store.contentDedupe.recordRun(reviewing.length, "completed", reviewed)
        } catch (error) {
          for (const job of reviewing) store.contentDedupe.finish(job.pair, job.initial)
          if (!(error instanceof ContentModelDeferred))
            store.contentDedupe.recordRun(reviewing.length, "failed")
        }
      }
    }
    return { processed: pairs.length, modelPairs }
  } catch (error) {
    if (error instanceof ContentModelDeferred) {
      for (const pair of pairs) store.contentDedupe.defer(pair)
      return { processed: 0, deferred: pairs.length }
    }
    for (const pair of pairs) store.contentDedupe.finish(pair, null)
    store.contentDedupe.recordRun(pairs.length, "failed")
    return { processed: 0, failed: pairs.length }
  }
}

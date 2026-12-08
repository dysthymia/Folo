import { xStatusId } from "@follow/information-core"

import type { AIConfigStore } from "./ai-config"
import { articleModel, articleRef } from "./article-record-capture"
import type { runCodexJson } from "./codex"
import type { ContentDedupeItem, ContentDedupePair } from "./content-dedupe"
import {
  comparableDedupePhotos,
  contentDedupeEventEvidence as evidence,
  contentDedupeNeedsFullText,
  contentDedupeReferencesComplete,
  insufficientDedupeText,
} from "./content-dedupe-evidence"
import { ContentModelDeferred } from "./content-model-backoff"
import { independentReadingFact } from "./content-reading-evidence"
import { roundupSourceVersion } from "./content-roundup-evidence"
import type { FoloReader, Source, SourceEntry } from "./folo"
import { inspectMaterialContext, missingMaterialContext } from "./material-context"
import type {
  SemanticDuplicateCandidate,
  SemanticDuplicateEntry,
  SemanticDuplicateEvaluation,
} from "./semantic-dedupe"
import {
  evaluateSemanticDuplicateCandidates,
  SEMANTIC_DUPLICATE_PROMPT_VERSION,
} from "./semantic-dedupe"
import { sourceText } from "./service"
import { sqliteBusyCode } from "./sqlite-write"
import type { Store } from "./store"
import { xDedupePhotoHash, xDedupePhotos } from "./x-dim-media"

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

// 另有新信息或模型选中的最佳原文是未读时，已读稿只作参考，不能反向隐藏最佳原文。
export function contentDedupeReadingPolicy(
  pair: ContentDedupePair,
  result: SemanticDuplicateEvaluation,
): SemanticDuplicateEvaluation {
  if (!result.duplicate) return result
  const hide = pair.items.find((item) => item.entry.id === result.hideEntryId)
  if (result.verdict === "equivalent" && hide?.entry.read === false) return result
  return {
    ...result,
    duplicate: false,
    keepEntryId: null,
    hideEntryId: null,
    reason: "存在新增信息或最佳原文仍未读，保留双方原文。",
  }
}

function cachedOfficialMaterial(store: Store, item: ContentDedupeItem): SourceEntry | null {
  const entry = item.entry
  // 浏览器签名包含完整媒体数组，上游缓存没有相同签名；此时仍定点读取官方详情。
  if (entry.materialVersion || (!entry.updatedAt && !entry.roundupMaterial?.version)) return null
  const current = store.automation.current(entry.sourceKey, entry.id)
  if (!current) return null
  const body = current.body
  const sameFullText =
    !!entry.roundupMaterial?.version && roundupSourceVersion(body) === entry.roundupMaterial.version
  if (entry.roundupMaterial && !sameFullText) return null
  // 原文全文指纹一致可直接复用本地官方输入；媒体计数不明时仍要求独立的完整材料回执。
  const verified = store.processingState.material(current) === "complete"
  if (!verified && !(sameFullText && entry.mediaLength === 0 && body.mediaLength === 0)) return null
  const normalize = (text: string | null | undefined) =>
    (text ?? "").normalize("NFKC").replaceAll(/\s+/gu, " ").trim()
  // 完整回执绑定当前 processing 正文指纹，还要核对标签侧的上游修订、身份与预览。
  if (
    (entry.updatedAt && body.updatedAt !== entry.updatedAt) ||
    body.id !== entry.id ||
    body.sourceKey !== entry.sourceKey ||
    body.url !== entry.url ||
    Date.parse(body.publishedAt) !== Date.parse(entry.publishedAt) ||
    normalize(body.title).slice(0, 500) !== entry.title ||
    normalize(body.description).slice(0, 1000) !== entry.description ||
    (entry.mediaLength != null && entry.mediaLength !== body.mediaLength) ||
    (entry.attachmentsDuration != null && entry.attachmentsDuration !== body.attachmentsDuration) ||
    (entry.content &&
      !normalize(sourceText(body.originalContent ?? body.content ?? "")).startsWith(entry.content))
  )
    return null
  if (evidence({ ...item, material: body }).contentComplete) return body
  // 已有当前版本的文字与引文可直接用于少量配图候选，无需再读同一份官方详情。
  return sameFullText && xDedupePhotos(body) && contentDedupeReferencesComplete(body) ? body : null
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
  await store.waitForWrite(() => store.contentDedupe.plan())
  // 暂停模型期间仍更新本地候选索引，保留尚未提交的比较。
  if (options.canStart?.() === false) return null
  // 事件种子由各原文独立产生，不同种子仍需按正常候选路径核对全文。
  const pairs = await store.waitForWrite(() => store.transaction(() => store.contentDedupe.claim()))
  if (!pairs.length) return null
  const saveMaterial = (item: ContentDedupeItem, material: SourceEntry | null) =>
    store.waitForWrite(() => store.contentDedupe.saveMaterial(item, material))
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
            const official = cachedOfficialMaterial(store, item)
            if (official) {
              await saveMaterial(item, official)
              hydrated.set(item.seq, item)
              continue
            }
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
            // 详情补齐引用核验标记后签名会变化；先保留未增补的官方版本以对应标签来源。
            const expectedVersion = item.entry.roundupMaterial?.version
            const originalVersion = expectedVersion && roundupSourceVersion(material)
            if (
              kind !== "inbox" &&
              (!sourceText(material.content ?? "") ||
                contentDedupeNeedsFullText(material) ||
                missingMaterialContext(material).includes("text"))
            ) {
              // 文本提取可能去掉引用、媒体和截断占位，核对 X 帖时保留原始 HTML 一并检查。
              if (xStatusId(material.url)) material.originalContent ??= material.content
              material.content = await reader.readability(material.id)
            }
            material = await reader.hydrateLinkedMaterials(material, signal)
            const inspection = inspectMaterialContext(material)
            if (Object.keys(inspection.verified).length)
              material.context = { ...material.context, ...inspection.verified }
            await saveMaterial(
              item,
              contentDedupeNeedsFullText(material) ||
                (expectedVersion &&
                  originalVersion !== expectedVersion &&
                  roundupSourceVersion(material) !== expectedVersion)
                ? null
                : material,
            )
          } catch (error) {
            if (sqliteBusyCode(error)) throw error
            await saveMaterial(item, null)
          }
        }
        hydrated.set(item.seq, item)
      }
    // 抓取正文期间规则也可能变化，模型发送前重新核对，范围外任务保留待后续重评。
    const permittedPairs = await store.waitForWrite(() =>
      pairs.filter((pair) => {
        if (store.contentDedupe.permitted(pair)) return true
        store.contentDedupe.defer(pair, "当前规则不再允许比较")
        return false
      }),
    )
    const candidates = permittedPairs.map(candidate)
    const paid: SemanticDuplicateCandidate[] = []
    const paidPairs: ContentDedupePair[] = []
    const sent = new Set<string>()
    let characters = 0
    let remainingPhotos = 4
    const failedPhotos = new Set<number>()
    // 先严格匹配正文与作者，再动用每批四张、每张 1 MiB 的字节预算。已有摘要不占预算。
    const verifyPhotos = async (pair: ContentDedupePair): Promise<boolean | "defer"> => {
      const photos = comparableDedupePhotos(...pair.items)
      if (!photos || pair.items.some(({ seq }) => failedPhotos.has(seq))) return false
      const missing = pair.items.flatMap((item, index) =>
        store.contentDedupe.photoHashes(item) ? [] : [{ item, urls: photos[index]! }],
      )
      const needed = missing.reduce((count, job) => count + job.urls.length, 0)
      if (needed > remainingPhotos) return "defer"
      for (const { item, urls } of missing) {
        try {
          const hashes: string[] = []
          for (const url of urls) {
            signal.throwIfAborted()
            if (!store.contentDedupe.permitted(pair) || options.canStart?.() === false)
              return "defer"
            remainingPhotos--
            hashes.push(await xDedupePhotoHash(url, signal))
          }
          await store.waitForWrite(() => store.contentDedupe.savePhotoHashes(item, hashes))
        } catch (error) {
          if (sqliteBusyCode(error)) throw error
          signal.throwIfAborted()
          failedPhotos.add(item.seq)
          return false
        }
      }
      return store.contentDedupe.sameVerifiedPhotos(...pair.items)
    }
    // 等锁只重试同一次结算，保留精确比较的阶段和原判定。
    const finishPair = (...args: Parameters<typeof store.contentDedupe.finish>) =>
      store.waitForWrite(() => store.contentDedupe.finish(...args))
    for (const [index, comparison] of candidates.entries()) {
      const pair = permittedPairs[index]!
      const [left, right] = comparison.entries
      const verifiedPhotos =
        !left.contentComplete && !right.contentComplete && (await verifyPhotos(pair))
      if (verifiedPhotos === "defer") {
        await store.waitForWrite(() =>
          store.contentDedupe.defer(pair, "图片核验预算或规则限制，稍后再比较"),
        )
        continue
      }
      if (
        !verifiedPhotos &&
        [left, right].some(
          (item) => item.contentComplete && insufficientDedupeText(item.content ?? ""),
        )
      ) {
        await finishPair(pair, {
          pairKey: pair.key,
          duplicate: false,
          confidence: 0,
          status: "incomplete",
          keepEntryId: null,
          hideEntryId: null,
          reason: "短文缺乏可核对的事件信息，保留双方原文。",
        })
        continue
      }
      // 只有双方完整且正文逐字一致才走零模型调用路径；标题或URL相同不够。
      if (
        verifiedPhotos ||
        (left.contentComplete &&
          right.contentComplete &&
          left.title.length >= 8 &&
          left.title === right.title &&
          sourceText(left.content ?? "").length >= 24 &&
          left.content === right.content &&
          left.publishedAt.slice(0, 10) === right.publishedAt.slice(0, 10) &&
          !pair.items.some((item) => xStatusId(item.entry.url)))
      ) {
        await finishPair(
          pair,
          contentDedupeReadingPolicy(pair, {
            pairKey: pair.key,
            duplicate: true,
            confidence: 1,
            status: "decided",
            verdict: "equivalent",
            keepEntryId: comparison.keepEntryId,
            hideEntryId: comparison.testEntryId,
            reason: verifiedPhotos
              ? "同一发布者的完整图文及引文一致，每张原图的完整文件摘要相同。"
              : "候选文章的完整正文一致。",
          }),
          "exact_dedupe",
        )
        continue
      }
      if (!left.contentComplete || !right.contentComplete) {
        await finishPair(pair, {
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
      // 双方当前原文齐备，且已由同一事件的共享分析定位到不同数据，只能得出保留双方的结论。
      const [one, two] = pair.items.map(
        ({ material }) => material && store.contentTags.sharedReading(material),
      )
      if (
        one &&
        two &&
        one.topic === two.topic &&
        (independentReadingFact(one.reading, sourceText(right.content ?? "")) ||
          independentReadingFact(two.reading, sourceText(left.content ?? "")))
      ) {
        await finishPair(pair, {
          pairKey: pair.key,
          duplicate: false,
          confidence: 1,
          status: "decided",
          keepEntryId: null,
          hideEntryId: null,
          reason: "同一事件的已核实原文包含不同数据，保留两篇。",
        })
        continue
      }
      const extra = comparison.entries
        .filter((entry) => !sent.has(entry.itemId))
        .reduce((sum, entry) => sum + (entry.content?.length ?? 0), 0)
      // 未发送的候选留给后续批次，单次全文总量有上限，不能截断正文后继续判重。
      if (characters + extra > 120_000 && paid.length) {
        await store.waitForWrite(() => store.contentDedupe.defer(pair, "全文超出本批字符预算"))
        continue
      }
      characters += extra
      for (const entry of comparison.entries) sent.add(entry.itemId)
      paid.push(comparison)
      paidPairs.push(pair)
    }
    let modelPairs = 0
    if (paid.length) {
      // 保留当前 AI 设置的推理档位。
      const config = await options.aiConfig.read()
      const execution = await options.aiConfig.execution(config)
      const allowed = paidPairs.map((pair) => store.contentDedupe.permitted(pair))
      await store.waitForWrite(() => {
        for (const [index, pair] of paidPairs.entries())
          if (!allowed[index]) store.contentDedupe.defer(pair, "发送前规则范围已变化")
      })
      const currentPaid = paid.filter((_, index) => allowed[index])
      if (!currentPaid.length) return { processed: pairs.length, modelPairs: 0 }
      modelPairs = currentPaid.length
      const evaluate = options.evaluate ?? evaluateSemanticDuplicateCandidates
      const evaluationOptions = {
        requireAllResults: true,
        eventEquivalence: true,
        factIdentity: "entry-id" as const,
        concurrencyLimit: 5,
        aiConfig: config,
        runtimeDir: options.runtimeDir,
        signal,
        qianwen: execution,
        execute: options.execute,
        captureExecute(
          sent: SemanticDuplicateCandidate[],
          execute: typeof runCodexJson,
          review: boolean,
        ) {
          const keys = new Set(sent.map((item) => item.pairKey))
          const batch = paidPairs.filter((pair) => keys.has(pair.key))
          return articleModel(
            store.contentDedupe.articleRecord,
            batch[0]!.items[0].owner,
            () => ({
              stage: "semantic_dedupe",
              batchId: batch[0]!.attempt,
              rule: review ? "semantic-dedupe-review" : "semantic-dedupe",
              version: String(SEMANTIC_DUPLICATE_PROMPT_VERSION),
              inputSummary:
                (review ? "冲突复核 " : "首次比较 ") + batch.map((pair) => pair.key).join("、"),
              refs: [
                ...new Map(
                  batch.flatMap(({ items }) => items.map((item) => [item.seq, item] as const)),
                ).values(),
              ].map(({ entry, version }) => articleRef(entry, version)),
            }),
            execute,
          )
        },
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
      // 模型已经返回，等锁仅重试本地结算。补判候选随同成功的事务返回。
      await store.waitForWrite(() =>
        store.transaction(() => {
          review.length = 0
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
        }),
      )
      // 只补判身份或证据冲突的候选，复用已获取正文，补判仍冲突时按无效结论保存。
      const reviewing = await store.waitForWrite(() =>
        review.filter((job) => {
          if (!signal.aborted && store.contentDedupe.permitted(job.pair)) return true
          store.contentDedupe.finish(job.pair, job.initial)
          return false
        }),
      )
      if (reviewing.length) {
        modelPairs += reviewing.length
        try {
          const reviewed = await evaluate({
            ...evaluationOptions,
            candidates: reviewing.map((job) => job.candidate),
            review: true,
          })
          await store.waitForWrite(() =>
            store.transaction(() => {
              for (const job of reviewing) {
                const result = resultFor(job.pair, reviewed.evaluations)
                store.contentDedupe.finish(job.pair, result ?? job.initial)
              }
              store.contentDedupe.recordRun(reviewing.length, "completed", reviewed)
            }),
          )
        } catch (error) {
          if (sqliteBusyCode(error)) throw error
          await store.waitForWrite(() =>
            store.transaction(() => {
              for (const job of reviewing) store.contentDedupe.finish(job.pair, job.initial)
              if (!(error instanceof ContentModelDeferred))
                store.contentDedupe.recordRun(reviewing.length, "failed")
            }),
          )
        }
      }
    }
    return { processed: pairs.length, modelPairs }
  } catch (error) {
    if (sqliteBusyCode(error)) throw error
    if (error instanceof ContentModelDeferred) {
      await store.waitForWrite(() => {
        for (const pair of pairs) store.contentDedupe.defer(pair, "共享模型退避中")
      })
      return { processed: 0, deferred: pairs.length }
    }
    await store.waitForWrite(() =>
      store.transaction(() => {
        for (const pair of pairs) store.contentDedupe.finish(pair, null)
        store.contentDedupe.recordRun(pairs.length, "failed")
      }),
    )
    return { processed: 0, failed: pairs.length }
  }
}

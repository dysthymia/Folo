import { createHash } from "node:crypto"

import { readingKey } from "./content-reading-evidence"
import type { ContentRoundup, RoundupSource } from "./content-roundups"

// 仅对本次不可变的卡片投影和去重版本记忆化，跨账号、换材料及撤销还原会产生新对象。
const representations = new WeakMap<
  ContentRoundup,
  { external: ReadonlyMap<string, string>; result: Map<string, string> }
>()
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
const revisionOf = (value: unknown) => Number.parseInt(hash(value).slice(0, 12), 16) || 1
export const legacyRevision = (title: string, sources: RoundupSource[]) =>
  revisionOf([title, sources.map(({ reading: _reading, ...original }) => original)])
export const isRelated = (source: RoundupSource) => source.reading?.kind === "analysis"

// 卡内确认的同文和已有去重回执共用代表，任何关系都不能指到范围外的原文。
export function cardRepresentatives(card: ContentRoundup, external: ReadonlyMap<string, string>) {
  const cached = representations.get(card)
  if (cached?.external === external) return cached.result
  const keepers = new Map<string, string>()
  const ids = new Set(card.sources.map((s) => s.id))
  const exact = new Map<string, RoundupSource>()
  for (const source of card.sources) {
    const keeper = external.get(source.id)
    if (keeper && ids.has(keeper) && keeper !== source.id) keepers.set(source.id, keeper)
    const key = source.reading?.exactKey
    if (!key || keeper === source.id || keepers.has(source.id)) continue
    const prior = exact.get(key)
    if (!prior) {
      exact.set(key, source)
      continue
    }
    const best = prior.description.length >= source.description.length ? prior : source
    keepers.set(best === prior ? source.id : prior.id, best.id)
    exact.set(key, best)
  }
  const originals = new Map<string, string>()
  for (const source of card.sources) {
    const quote = source.reading?.quote
    if (quote && !quote.relay && !keepers.has(source.id)) originals.set(quote.key, source.id)
  }
  for (const source of card.sources) {
    const quote = source.reading?.quote
    const keeper = quote?.relay && originals.get(quote.key)
    if (keeper && external.get(source.id) !== source.id && !keepers.has(source.id))
      keepers.set(source.id, keeper)
  }
  for (const [id, keeper] of keepers) {
    const path = new Set([id])
    let root = keeper
    while (keepers.has(root) && !path.has(root)) {
      path.add(root)
      root = keepers.get(root)!
    }
    if (path.has(root)) keepers.delete(id)
    else keepers.set(id, root)
  }
  representations.set(card, { external, result: keepers })
  return keepers
}

type ReaderRow = { read_revision?: unknown; read_signals?: unknown }
function computeReadingView(
  card: ContentRoundup,
  keepers: ReadonlyMap<string, string>,
  state?: ReaderRow,
) {
  const readRevision = Number(state?.read_revision ?? 0)
  let seen: Set<string> | undefined =
    typeof state?.read_signals === "string"
      ? new Set<string>(JSON.parse(state.read_signals) as string[])
      : undefined
  const snapshot = new Set<string>()
  const important = new Map<string, string[]>()
  let unseenLegacySource = false
  const seenEquivalent = new Set<string>()
  const idKey = (s: RoundupSource) =>
    `source:${readingKey(JSON.stringify([s.id, s.title, s.description]))}`
  const keysOf = (s: RoundupSource) =>
    (s.reading?.quotes ?? []).map(
      (q) => `${s.reading?.kind === "correction" ? "correction" : "fact"}:${readingKey(q.text)}`,
    )
  const remember = (s: RoundupSource, into: Set<string>) => {
    into.add(idKey(s))
    for (const key of keysOf(s)) {
      into.add(key)
      if (key.startsWith("correction:")) into.add(key.replace("correction:", "fact:"))
    }
  }
  // 旧客户端只存下完整修订。可逐字还原的历史前缀可以安全升级，不能推断读过任意缺失的资料。
  if (
    readRevision &&
    !seen &&
    readRevision !== card.revision &&
    readRevision !== card.legacyRevision
  ) {
    for (let skip = 1; skip <= 8 && card.sources.length - skip >= 2; skip++) {
      const prefix = card.sources.slice(skip)
      if (legacyRevision(card.title, prefix) !== readRevision) continue
      seen = new Set()
      for (const source of prefix) remember(source, seen)
      break
    }
  }
  if (seen)
    for (const source of card.sources) {
      const keeper = keepers.get(source.id)
      // 推荐转发只覆盖被引用的部分，不能替代表文章确认作者新增的事实。
      if (keeper && !source.reading?.quote?.relay && seen.has(idKey(source)))
        seenEquivalent.add(keeper)
    }
  const acknowledged =
    readRevision === card.revision || (!seen && readRevision === card.legacyRevision)
  const delta = new Set<string>()
  let headline: string | undefined
  const arrival = (s: RoundupSource) => s.reading?.observedAt ?? Date.parse(s.publishedAt)
  const ordered = [...card.sources].sort(
    (a, b) => arrival(a) - arrival(b) || a.id.localeCompare(b.id),
  )
  const hasReading = card.sources.some((source) => source.reading)
  let updatedAt =
    hasReading && ordered[1] ? new Date(arrival(ordered[1])).toISOString() : card.updatedAt
  let headlinePublished = ""
  for (const source of ordered) {
    // 重复回执或迟到转述不会把卡再顶上来。真正迟到的新事实按首次确认时间提醒，原文仍显示发稿时间。
    const keys = keysOf(source).filter((key) => !snapshot.has(key))
    remember(source, snapshot)
    if (keepers.has(source.id) || isRelated(source)) continue
    const kind = source.reading?.kind
    // 老卡的新成员可能早于价值分级。保留当时的时间和未读资格，读过此前的前缀不代表读过它。
    if (!kind || kind === "unassessed") {
      if (source.publishedAt > updatedAt) updatedAt = source.publishedAt
      if (seen && !acknowledged && !seen.has(idKey(source)) && !seenEquivalent.has(source.id))
        unseenLegacySource = true
      continue
    }
    const explicit = kind === "development" || kind === "correction"
    if (!explicit) continue
    if (!keys.length) continue
    important.set(source.id, keys)
    const firstSeen = new Date(arrival(source)).toISOString()
    if (firstSeen > updatedAt) updatedAt = firstSeen
    if (source.reading?.headline && source.publishedAt >= headlinePublished) {
      headline = source.reading.headline
      headlinePublished = source.publishedAt
    }
    if (
      readRevision &&
      !acknowledged &&
      !seenEquivalent.has(source.id) &&
      (!seen || keys.some((key) => !seen.has(key)))
    )
      delta.add(source.id)
  }
  // 无法匹配的旧回执保留原有提醒；已获得明细快照后，用事实集合处理“有删除、无新增”的情况。
  const unreadLegacy = Boolean(readRevision && !acknowledged && !seen)
  const hasImportantUpdate = Boolean(readRevision && (delta.size || unreadLegacy))
  return {
    read: Boolean(readRevision) && !hasImportantUpdate && !unseenLegacySource,
    hasImportantUpdate,
    delta,
    snapshot,
    substantiveRevision: hasReading
      ? revisionOf([card.id, [...new Set([...important.values()].flat())].sort()])
      : card.revision,
    updatedAt,
    title: headline && !card.title.includes(headline) ? `${card.title} · ${headline}` : card.title,
  }
}

// 列表分页和重复打开同一修订只计算一次。已读回执变化只清除对应卡片的缓存。
const views = new WeakMap<
  ContentRoundup,
  {
    keepers: ReadonlyMap<string, string>
    revision: unknown
    signals: unknown
    result: ReturnType<typeof computeReadingView>
  }
>()
export function readingView(
  card: ContentRoundup,
  keepers: ReadonlyMap<string, string>,
  state?: ReaderRow,
) {
  const cached = views.get(card)
  if (
    cached &&
    cached.keepers === keepers &&
    cached.revision === state?.read_revision &&
    cached.signals === state?.read_signals
  )
    return cached.result
  const result = computeReadingView(card, keepers, state)
  views.set(card, { keepers, revision: state?.read_revision, signals: state?.read_signals, result })
  return result
}

import { createHash } from "node:crypto"

import { xStatusId } from "@follow/information-core"
import { parseHTML } from "linkedom"
import { z } from "zod"

import {
  contentDedupeNeedsFullText,
  contentDedupeReferencesComplete,
  insufficientDedupeText,
} from "./content-dedupe-evidence"
import type { SourceEntry } from "./folo"
import { missingMaterialContext } from "./material-context"
import { sourceText } from "./service"

// 只保存既有标签预算能容纳的原文摘录；完整文本的签名另行验证，不能用简介代替正文。
type TextSpan = { start: number; end: number }
type OriginalLink = TextSpan & { label: string; url: string }
export type RoundupMaterial = {
  excerpt: string
  version: string
  spans?: TextSpan[]
  links?: OriginalLink[]
  quoteStarts?: number[]
  exactKey?: string
  quote?: { key: string; relay: boolean }
}
const gap = "\n[…]\n"
const clean = (value: string) => value.normalize("NFKC").replaceAll(/\s+/gu, " ").trim()
const normalizeName = (value: string) =>
  clean(value)
    .replaceAll(/[\p{P}\s]/gu, "")
    .toLowerCase()
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

// 摘录携带 sourceText 正文的 UTF-16 半开区间，只保存本来允许发送的首、中、尾三段。
function excerptSpans(text: string, budget: number): TextSpan[] {
  if (text.length <= budget) return [{ start: 0, end: text.length }]
  const size = Math.floor((budget - 2 * gap.length) / 3)
  const middle = Math.floor((text.length - size) / 2)
  // 证据位置沿用 UTF-16 偏移；遇到跨边界的表情或罕见汉字时，向段内收一位。
  const splitsCharacter = (offset: number) => {
    const code = text.charCodeAt(offset)
    return code >= 0xdc00 && code <= 0xdfff
  }
  return [0, middle, text.length - size].map((offset) => ({
    start: offset + Number(splitsCharacter(offset)),
    end: offset + size - Number(splitsCharacter(offset + size)),
  }))
}
export function roundupExcerpt(text: string, budget: number) {
  return excerptSpans(text, budget)
    .map(({ start, end }) => text.slice(start, end))
    .join(gap)
}

// 旧提示曾折叠空白与全半角标点；仅复原排版差异，最终保存的仍是原文逐字切片。
function matches(text: string, selector: string, legacy: boolean): TextSpan[] {
  if (!selector.trim()) return []
  const han = /\p{Script=Han}/u
  const digit = /\d/u
  const near = (a: string, b: string) =>
    (han.test(a) && (han.test(b) || digit.test(b))) || (digit.test(a) && han.test(b))
  const chars = Array.from(selector.trim())
  const terms = legacy
    ? chars.filter((c, i) => c !== " " || !near(chars[i - 1] ?? "", chars[i + 1] ?? ""))
    : chars
  const punctuation = [",，", ";；", ":：", "!！", "?？", "(（", ")）", ".．"]
  const pattern = terms
    .map((c, i) => {
      if (!legacy) return escapeRe(c)
      if (/\s/u.test(c)) return "\\s+"
      const marks = punctuation.find((pair) => pair.includes(c))
      return (
        (i && near(terms[i - 1]!, c) ? "\\s*" : "") + (marks ? `[${escapeRe(marks)}]` : escapeRe(c))
      )
    })
    .join("")
  return Array.from(text.matchAll(new RegExp(pattern, "gu")), (m) => ({
    start: m.index!,
    end: m.index! + m[0].length,
  }))
}
type Literal = TextSpan & { text: string }
function literal(text: string, selector: string, base: number, legacy: boolean): Literal | null {
  // 原语种按完整词定位，例如“I”不能同时命中“In”。两处完整原词仍然歧义。
  const word = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{M}_]/u
  const found = matches(text, selector, legacy).filter(
    ({ start, end }) =>
      legacy ||
      (!(word.test(text[start]!) && word.test(text[start - 1] ?? "")) &&
        !(word.test(text[end - 1]!) && word.test(text[end] ?? ""))),
  )
  if (found.length !== 1) return null
  const { start, end } = found[0]!
  return { start: base + start, end: base + end, text: text.slice(start, end) }
}

// 正文里的原帖地址、引文或附件状态变了，即使可见文字一样也须撤回旧凭据。
export function roundupSourceVersion(entry: SourceEntry) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        entry.content,
        entry.originalContent ?? null,
        entry.linkedMaterials?.map(({ url, status, content }) => [url, status, content]) ?? [],
        entry.context?.quote ?? null,
        entry.context?.thread ?? null,
        entry.context?.images ?? null,
        entry.context?.links ?? null,
        entry.imageCount ?? null,
        entry.mediaLength ?? null,
        entry.attachmentsDuration ?? null,
      ]),
    )
    .digest("hex")
}
export function roundupMaterial(
  entry: SourceEntry,
  version = roundupSourceVersion(entry),
): RoundupMaterial | undefined {
  if (
    !entry.content ||
    entry.context?.images === "missing" ||
    entry.context?.images === "failed" ||
    contentDedupeNeedsFullText(entry) ||
    missingMaterialContext(entry).length ||
    !contentDedupeReferencesComplete(entry)
  )
    return undefined
  const full = sourceText(entry.content)
  if (!full) return undefined
  // 正文与链接结构、发布时间和标题均相同的完整文字报道才允许本地折叠。X 的独立作者和媒体仍走专门的比较。
  const exact =
    full.length >= 24 &&
    !insufficientDedupeText(entry.content) &&
    !xStatusId(entry.url) &&
    !/<(?:img|audio|video|iframe|object|embed)\b/iu.test(entry.content) &&
    !entry.imageCount &&
    !entry.mediaLength &&
    !entry.attachmentsDuration &&
    !entry.linkedMaterials?.length &&
    entry.title?.trim().length >= 8
      ? createHash("sha256")
          .update(
            JSON.stringify([
              entry.title,
              entry.content,
              entry.originalContent ?? null,
              entry.publishedAt.slice(0, 10),
            ]),
          )
          .digest("hex")
      : undefined
  const spans = excerptSpans(full, 1200)
  const links: OriginalLink[] = []
  let quote: RoundupMaterial["quote"]
  const quoteStarts: number[] = []
  // 只认具有永久期号的统计发布机关原文；新闻链接、门户、滚动发布页及同日发稿都不能作凭据。
  if (/<(?:a|hr|blockquote)[\s/>]/iu.test(entry.content)) {
    const { document } = parseHTML(`<html><body>${entry.content}</body></html>`)
    // 原帖链接与整份引文的文字、结构均相同才可共用；推荐语以外的作者补充始终单列。
    const blocks = document.querySelectorAll("hr + div, blockquote")
    if (
      xStatusId(entry.url) &&
      blocks.length === 1 &&
      !entry.imageCount &&
      !entry.mediaLength &&
      !entry.attachmentsDuration &&
      !entry.linkedMaterials?.length &&
      !document.querySelector("img,audio,video,iframe,object,embed") &&
      !missingMaterialContext(entry).length
    ) {
      const block = blocks[0]!
      const urls = Array.from(block.querySelectorAll("a[href]")).map(
        (link) => link.getAttribute("href") ?? "",
      )
      const url = urls.at(-1)
      const status = url && xStatusId(url)
      if (
        status &&
        status !== xStatusId(entry.url) &&
        sourceText(block.innerHTML).length >= 100 &&
        !insufficientDedupeText(block.innerHTML) &&
        /Link:\s*$/iu.test(block.textContent?.slice(0, -url.length).trim() ?? "")
      ) {
        const copy = document.body.cloneNode(true) as typeof document.body
        copy.querySelector("hr + div, blockquote")?.remove()
        const own = sourceText(copy.innerHTML).trim()
        const relay =
          !copy.querySelector("a[href]") &&
          /^(?:(?:a )?(?:good|great) read|worth reading|recommended reading|转发(?:微博)?|值得一读|推荐阅读|RT)?[.!。！\s]*$/iu.test(
            own,
          )
        quote = {
          key: createHash("sha256")
            .update(JSON.stringify([status, block.innerHTML]))
            .digest("hex"),
          relay,
        }
      }
    }
    // Folo 的引文分隔线在纯文本中没有宽度；记录真实署名块的起点，不能把前一条作者的正文连进署名。
    for (const node of Array.from(document.querySelectorAll("hr + div, blockquote")).slice(0, 4)) {
      const sample = sourceText(node.innerHTML).slice(0, 100)
      if (!/^[^:\n：]{1,80}[:：]/u.test(sample)) continue
      const at = full.indexOf(sample)
      if (
        at >= 0 &&
        !full.includes(sample, at + 1) &&
        spans.some((s) => s.start <= at && at < s.end)
      )
        quoteStarts.push(at)
    }
    for (const node of document.querySelectorAll("a[href]")) {
      if (links.length >= 4) break
      const label = node.textContent?.trim()
      if (!label || label.length > 160) continue
      try {
        const url = new URL(node.getAttribute("href")!, entry.url ?? undefined)
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          url.search ||
          !/(?:^|\.)(?:bls\.gov|bea\.gov|census\.gov|federalreserve\.gov|stats\.gov\.cn|ons\.gov\.uk|statcan\.gc\.ca|ec\.europa\.eu)$/iu.test(
            url.hostname,
          ) ||
          !/archives?\/|releases?[./_-]|bulletins?\/|press[./_-]|tjsj\/|sj\/zxfb\//iu.test(
            url.pathname,
          ) ||
          !/\d{6,}|(?:19|20)\d{2}[-_/]\d{2}[-_/]\d{2}/u.test(url.pathname) ||
          /latest|current|index(?:\.|\/|$)/iu.test(url.pathname)
        )
          continue
        const at = full.indexOf(label)
        if (
          at < 0 ||
          full.includes(label, at + 1) ||
          !spans.some((x) => at >= x.start && at + label.length <= x.end)
        )
          continue
        url.hash = ""
        if (url.href.length <= 320)
          links.push({ url: url.href, label, start: at, end: at + label.length })
      } catch {
        /* 非法地址不能作为报告标识。 */
      }
    }
  }
  return {
    excerpt: roundupExcerpt(full, 1200),
    version,
    spans,
    ...(exact ? { exactKey: exact } : {}),
    ...(quote ? { quote } : {}),
    ...(links.length ? { links } : {}),
    ...(quoteStarts.length ? { quoteStarts } : {}),
  }
}

// 两种凭据由互斥的 kind 区分。普通联合生成模型接口支持的 anyOf。
const reportSelector = z.union([
  z.object({ kind: z.literal("link"), url: z.string().min(1).max(320) }).strict(),
  z
    .object({
      kind: z.literal("bulletin"),
      issuer: z.string().min(2).max(100),
      code: z.string().min(4).max(70),
    })
    .strict(),
])
const eventFields = z
  .object({
    subject: z.string().min(1).max(80),
    action: z.string().min(2).max(120),
    anchor: z.string().min(6).max(240),
  })
  .strict()
const common = z
  .object({
    sameEvent: z.string().min(1).max(90).nullable(),
    recurring: z.boolean(),
    occurrence: z.string().min(1).max(50).nullable(),
  })
  .strict()
// 新模型只填写原语种选择器；中文 topic、section 供显示，永不用于补写原句或动作。
export const nativeRoundupEventSchema = common.extend({
  original: eventFields,
  report: reportSelector.nullable(),
})
const legacyEventSchema = eventFields.extend({
  ...common.shape,
  sameEvent: common.shape.sameEvent.optional(),
  report: reportSelector.nullable().optional(),
  native: z.boolean().optional(),
})
export const roundupEventSchema = z.union([
  legacyEventSchema,
  nativeRoundupEventSchema.transform(({ original, ...rest }) => ({
    ...rest,
    ...original,
    native: true,
  })),
])
type EventProof = z.infer<typeof legacyEventSchema>
export type GroundedRoundupEvent = {
  name: string
  anchor: Literal
  subject: Literal
  action: Literal
  recurring: boolean
  occurrence: string | null
  report: ({ key: string } & Literal) | null
}
export type EventBinding = { name: string; occurrence: string | null; reportKey?: string | null }

function verifiedReport(
  material: RoundupMaterial,
  anchor: Literal,
  selector: EventProof["report"],
): GroundedRoundupEvent["report"] {
  if (!selector) return null
  if (selector.kind === "link") {
    const link = material.links?.find(
      (l) => l.url === selector.url && l.start >= anchor.start && l.end <= anchor.end,
    )
    return link ? { key: link.url, text: link.label, start: link.start, end: link.end } : null
  }
  const { issuer, code } = selector
  // 号必须被明确标为该机构发布的文号；同页的姓名、证券代码、普通数字和不同机构的同号没有此含义。
  if (
    !/^[A-Z0-9][\w./-]{2,68}[A-Z0-9]$/iu.test(code) ||
    !/\d/u.test(code) ||
    !/^(?=.*\p{L})[\p{L}\p{N} .·&'-]+$/u.test(issuer)
  )
    return null
  // 文号不能只有可循环使用的顺序号，发行机关也必须具有可区分的全称。
  if (
    !/(?:19|20)\d{2}(?:[-/.]\d|\d{2})|[A-Z]{2,}[-/]\d{2}[-/]\d{2,}/iu.test(code) ||
    /^(?:统计局|统计处|研究院|劳工部|统计部门|统计机构|statistics office|statistics bureau|department of labor)$/iu.test(
      issuer,
    )
  )
    return null
  const pattern = new RegExp(
    `${escapeRe(
      issuer,
    )}(?:\\s*(?:发布的?|出具的?|公布的?|issued|published|['’]s))?\\s*[,，:：]?\\s*(?:报告编号|公告编号|公报编号|通告编号|(?:report|release|bulletin)\\s+(?:no\\.?|number|id))\\s*[:：#]?\\s*${escapeRe(
      code,
    )}(?![A-Z0-9./_-])`,
    "giu",
  )
  const found = [...anchor.text.matchAll(pattern)]
  if (found.length !== 1) return null
  const raw = found[0]!
  // 回到整段检查发行机关左边界，截掉全称的前半部分不能把两个机关变成同一机关。
  const start = anchor.start + raw.index!
  let cursor = 0
  const intact = material.spans?.some((span) => {
    const text = material.excerpt.slice(cursor, cursor + span.end - span.start)
    cursor += text.length + gap.length
    if (start < span.start || start >= span.end || (span.start > 0 && start === span.start))
      return false
    const head =
      text
        .slice(0, start - span.start)
        .split(/[，,。！？;；:：()\n【】]/u)
        .at(-1)
        ?.trim() ?? ""
    return /^(?:据|根据|援引|见|发布机关|出具方|according to|from)?$/iu.test(head)
  })
  if (!intact) return null
  return {
    key: `bulletin:${issuer.toLowerCase()}:${code.toUpperCase()}`,
    text: raw[0],
    start: anchor.start + raw.index!,
    end: anchor.start + raw.index! + raw[0].length,
  }
}

// 同一正文里列出的背景链接、往期数据，以及另一句话中的统计日期，不能替当前动作辨认报告。
function supportsAction(material: RoundupMaterial, claim: TextSpan, action: Literal): boolean {
  let offset = 0
  for (const span of material.spans ?? []) {
    const body = material.excerpt.slice(offset, offset + span.end - span.start)
    offset += body.length + gap.length
    if (
      Math.min(action.start, claim.start) < span.start ||
      Math.max(action.end, claim.end) > span.end
    )
      continue
    const lo = Math.min(action.end, claim.end) - span.start
    const hi = Math.max(action.start, claim.start) - span.start
    if (lo < hi && /[。！？]|\n\n|[.!?]\s+[A-Z]/u.test(body.slice(lo, hi))) return false
    const prefix =
      body
        .slice(Math.max(0, claim.start - span.start - 80), claim.start - span.start)
        .split(/[。！？；;\n]/u)
        .at(-1) ?? ""
    return !/(?:对照|对比|另见|往期|上期|上月报告|历史报告|background|previous(?:ly)?|prior report|see also|as opposed to)[^，,。;；]{0,45}$/iu.test(
      prefix,
    )
  }
  return false
}

export function groundedRoundupEvent(
  material: RoundupMaterial | undefined,
  topic: string | null,
  event: EventProof | null | undefined,
  entities: readonly string[],
): GroundedRoundupEvent | null {
  if (!material?.spans || !topic || !event) return null
  // 没有坐标的旧任务保留标签，等自然取得同版本原文后才能产出新定位。已确认的历史归属直接读取。
  const anchors: Literal[] = []
  let offset = 0
  for (const span of material.spans) {
    const segment = material.excerpt.slice(offset, offset + span.end - span.start)
    for (const m of matches(segment, event.anchor, !event.native))
      anchors.push({
        start: span.start + m.start,
        end: span.start + m.end,
        text: segment.slice(m.start, m.end),
      })
    offset += segment.length + gap.length
  }
  if (anchors.length !== 1 || event.anchor.includes("[…]")) return null
  const anchor = anchors[0]!
  const subject = literal(anchor.text, event.subject, anchor.start, !event.native)
  const action = literal(anchor.text, event.action, anchor.start, !event.native)
  if (
    !subject ||
    !action ||
    !(subject.end <= action.start || action.end <= subject.start) ||
    !normalizeName(action.text) ||
    !normalizeName(subject.text) ||
    [subject.text, action.text, ...entities].some((v) => normalizeName(v) === normalizeName(topic))
  )
    return null
  // 引文里的第一人称只能指回有署名的原话；独立代词不能单凭模型填写的人名取得身份。
  if (event.native && /^(?:I|we)$/iu.test(subject.text)) {
    let cursor = 0
    const attributed = material.spans.some((span) => {
      const segment = material.excerpt.slice(cursor, cursor + span.end - span.start)
      cursor += segment.length + gap.length
      if (anchor.start < span.start || anchor.end > span.end) return false
      const prefix = segment.slice(0, anchor.start - span.start).trimEnd()
      return entities.some((name) => {
        if (!name.trim()) return false
        const found = new RegExp(`${escapeRe(name.trim())}\\s*[:：]$`, "iu").exec(prefix)
        if (!found) return false
        const at = span.start + found.index
        return (
          at === 0 ||
          /\s/u.test(prefix[found.index - 1] ?? "") ||
          !!material.quoteStarts?.includes(at)
        )
      })
    })
    if (!attributed) return null
  }
  const occurrence = event.occurrence && clean(event.occurrence)
  const report = verifiedReport(material, anchor, event.report)
  if (event.report && (!event.recurring || !report || !supportsAction(material, report, action)))
    return null
  if (event.recurring && !occurrence && !report) return null
  if (occurrence) {
    if (event.recurring && !/[0-9〇一二三四五六七八九十]/u.test(occurrence)) return null
    let offset = 0
    const inContext = material.spans.some((span) => {
      const segment = material.excerpt.slice(offset, offset + span.end - span.start)
      offset += segment.length + gap.length
      const dateline =
        span.start === 0
          ? (segment.match(
              /^[^,.，。:：!?！？]{1,45}(?:消息|讯|报道)[,，:：]\s*(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日[,，]\s*(?=据|根据|援引)/u,
            )?.[0].length ?? 0)
          : 0
      return matches(segment, occurrence, !event.native).some(
        (m) =>
          m.start >= dateline &&
          supportsAction(
            material,
            { start: span.start + m.start, end: span.start + m.end },
            action,
          ),
      )
    })
    if (!inContext) return null
  }
  const name = occurrence && !topic.includes(occurrence) ? `${topic}（${occurrence}）` : topic
  return name.length <= 60
    ? {
        name,
        anchor,
        subject,
        action,
        recurring: event.recurring,
        occurrence: occurrence || null,
        report,
      }
    : null
}

// 一篇没写统计期时，只有两篇各自核实的同一固定文号/报告链接才能补足关系；显式冲突一律拒绝。
export function matchesRoundupEvent(
  proof: GroundedRoundupEvent,
  topic: string,
  target: EventBinding,
) {
  if (!proof.recurring && target.reportKey) return false
  if (proof.report && target.reportKey && proof.report.key !== target.reportKey) return false
  if (proof.occurrence && target.occurrence && proof.occurrence !== target.occurrence) return false
  if (
    target.name === proof.name &&
    proof.occurrence === target.occurrence &&
    (!proof.recurring || proof.occurrence)
  )
    return true
  if (!proof.recurring || !proof.report || proof.report.key !== target.reportKey) return false
  const stem = (value: string, period: string | null) =>
    period && value.endsWith(`（${period}）`) ? value.slice(0, -period.length - 2) : value
  return (
    topic === target.name ||
    stem(proof.name, proof.occurrence) === stem(target.name, target.occurrence)
  )
}

// 两批都直接写明同一名当事人、公告机构、当次离世日期时，可复用事件起点。回顾、传闻和省略日期的原文仍需显式引用。
export function corroboratedEventIdentity(
  proof: GroundedRoundupEvent,
  organizations: readonly string[],
  publishedAt: string,
) {
  const { anchor, subject, action } = proof
  if (
    proof.recurring ||
    !/(?:去世|离世|逝世|辞世|passed away|died)$/iu.test(action.text) ||
    /否认|网传|谣言|辟谣|误传|澄清|传闻|假如|据传|网曝|否認|没有|并未|尚未|未曾|未获|假消息|rumou?r|hoax|denied|unconfirmed|did not|didn.t|not dead|[?？]/iu.test(
      anchor.text,
    )
  )
    return
  const who = normalizeName(subject.text)
  const authority = organizations
    .filter((name) => normalizeName(name).length >= 3 && anchor.text.includes(name))
    .map(normalizeName)
    .sort()
  const day = anchor.text.match(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/u)
  if (
    !day ||
    who.length < 4 ||
    !authority.length ||
    /回忆|回顾|周年|当年|往年|纪念日/u.test(anchor.text)
  )
    return
  const published = new Date(publishedAt)
  const year = Number(day[1] ?? published.getUTCFullYear())
  const stamp = Date.UTC(year, Number(day[2]) - 1, Number(day[3]))
  if (!Number.isFinite(stamp) || Math.abs(stamp - published.getTime()) > 3 * 86400_000) return
  return JSON.stringify(["death-announcement", who, authority, stamp])
}

// 每篇有证据的原文均可作为新事件起点。同名、同标签或同一人物不会产生同一个身份。
export function roundupEventSeed(owner: string, identity: string, version: string, name: string) {
  const id = createHash("sha256")
    .update(JSON.stringify(["roundup-event", owner, identity, version, name]))
    .digest("hex")
  return { id: `cte_${id.slice(0, 32)}`, name }
}

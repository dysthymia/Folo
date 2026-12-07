import { createHash } from "node:crypto"

import { z } from "zod"

import type { GroundedRoundupEvent, RoundupMaterial } from "./content-roundup-evidence"

// 首次标签请求顺带提取读者能在原文中核对的贡献；老回执缺此字段时仍可读取。
export const readingSelection = z
  .object({
    kind: z.enum(["report", "development", "correction", "analysis", "reaction", "context"]),
    quotes: z.array(z.string().min(6).max(200)).max(2),
    headline: z.string().min(4).max(48).nullable(),
  })
  .strict()
type Selection = z.infer<typeof readingSelection>
type Quote = { text: string; start: number; end: number }
export type ReadingEvidence = {
  kind: Selection["kind"] | "unassessed"
  quotes: Quote[]
  headline?: string
  observedAt?: number
  exactKey?: string
  quote?: RoundupMaterial["quote"]
}

function locate(material: RoundupMaterial, value: string): Quote | undefined {
  let cursor = 0
  let found: Quote | undefined
  for (const span of material.spans ?? []) {
    const text = material.excerpt.slice(cursor, cursor + span.end - span.start)
    cursor += text.length + "\n[…]\n".length
    const start = text.indexOf(value)
    if (start < 0) continue
    if (found || text.includes(value, start + 1) || value.includes("[…]")) return
    found = { text: value, start: span.start + start, end: span.start + start + value.length }
  }
  return found
}

// 旧回执只有角度及原语种定位。只有行情分析在本文同时给出具体数值和解释时才作独立分析展示。
export function readingEvidence(
  material: RoundupMaterial,
  event: GroundedRoundupEvent,
  section: string | null,
  selected?: Selection | null,
): ReadingEvidence {
  const exact = {
    ...(material.exactKey ? { exactKey: material.exactKey } : {}),
    ...(material.quote ? { quote: material.quote } : {}),
  }
  // 单纯更换纪念首页是事件回应；同篇若另有捐赠、决策、数字或新声明，继续逐项判断。
  if (selected === null) return { kind: "unassessed", quotes: [], ...exact }
  const whole = material.spans?.length === 1 && material.spans[0]?.start === 0
  if (
    whole &&
    material.excerpt.length <= 180 &&
    section &&
    /纪念|悼念|tribute/iu.test(section) &&
    /官网|首页|homepage/iu.test(event.anchor.text) &&
    /纪念|悼念|tribute/iu.test(event.anchor.text) &&
    !/\d|捐赠|任命|承诺|暂停|接任|donat|appoint|pledge/iu.test(material.excerpt)
  )
    return { kind: "reaction", quotes: [event.anchor], ...exact }
  if (selected) {
    const quotes = selected.quotes.flatMap((quote) => locate(material, quote) ?? [])
    if (quotes.length && quotes.length === selected.quotes.length) {
      const headline = selected.headline
      return {
        kind: selected.kind,
        quotes,
        ...exact,
        ...((selected.kind === "development" || selected.kind === "correction") &&
        headline &&
        quotes.some(({ text }) => text.includes(headline))
          ? { headline }
          : {}),
      }
    }
    // 模型引用缺失或改写时收回价值判断，保留可读原文。
    return { kind: "unassessed", quotes: [], ...exact }
  }
  if (section && /股价与估值|估值分析|valuation analysis/iu.test(section)) {
    for (const sentence of material.excerpt.split(/(?<=[。！？])|\n/u)) {
      const fact = sentence.trim()
      if (fact.length < 12 || fact.length > 200 || !/\d+(?:\.\d+)?\s*[%％]/u.test(fact)) continue
      if (
        !/股价|盘后|收盘|跌幅|shares|trading/iu.test(fact) ||
        !/估值|折价|风险|定价|预期|valuation|risk/iu.test(material.excerpt)
      )
        continue
      const quote = locate(material, fact)
      if (quote) return { kind: "analysis", quotes: [quote], ...exact }
    }
  }
  // 已有回执中的小标题只提供线索，具体的后续动作或独立论证仍须能在原句中定位。
  if (section && /更正|纠正|撤回(?:.*说法|.*声明)|corrected|retracted/iu.test(event.action.text))
    return { kind: "correction", quotes: [event.anchor], ...exact }
  if (
    section &&
    /恢复(?:运营|交易)|调[升降]至|上调至|下调至|调整为|换成了|changed (?:to|its)|raised .+ to|resumed trading/iu.test(
      event.action.text,
    )
  )
    return { kind: "development", quotes: [event.anchor], ...exact }
  if (section && !material.quote) {
    for (const sentence of material.excerpt.split(/(?<=[。！？])|\n/u)) {
      const fact = sentence.trim()
      if (
        fact.length > 200 ||
        !/如果.{4,100}(?:可见|表明|说明)|(?:the evidence shows|this suggests that).{12,}/iu.test(
          fact,
        )
      )
        continue
      const quote = locate(material, fact)
      if (quote) return { kind: "analysis", quotes: [quote], ...exact }
    }
  }
  return { kind: "report", quotes: [event.anchor], ...exact }
}

// 只接受能逐字核对的明确差异作“保留双方”捷径；是否隐藏仍需完整等价证据。
export function independentReadingFact(reading: ReadingEvidence, peer: string) {
  if (!["analysis", "development", "correction"].includes(reading.kind)) return false
  const numbers = (text: string) =>
    text
      .normalize("NFKC")
      .match(/[+-]?\d+(?:[.,]\d+)*\s*(?:[%人吨]|bp\b|万亿|亿元|亿美元|万元|公里)/giu) ?? []
  const other = new Set(numbers(peer).map((n) => n.replaceAll(/\s/gu, "")))
  return reading.quotes.some(({ text }) =>
    numbers(text).some((n) => !other.has(n.replaceAll(/\s/gu, ""))),
  )
}

// 身份与材料指纹分开：两个来源逐字相同的事实只算一个提醒，数值、正负号与标点保留。
export const readingKey = (value: string) =>
  createHash("sha256")
    .update(value.normalize("NFC").replaceAll(/\s+/gu, " ").trim())
    .digest("hex")
    .slice(0, 32)

import { describe, expect, it } from "vitest"

import { independentReadingFact, readingEvidence } from "./content-reading-evidence"
import {
  corroboratedEventIdentity,
  groundedRoundupEvent,
  roundupMaterial,
} from "./content-roundup-evidence"
import type { SourceEntry } from "./folo"

const at = "2026-03-08T03:00:00.000Z"
const anchor = "北岸大学公告，林春明教授于3月8日离世。"
const entry: SourceEntry = {
  id: "101",
  sourceKey: "feed/a",
  publishedAt: at,
  read: false,
  url: "https://example.org/101",
  title: "北岸大学发布公告",
  content: `<p>${anchor}</p><p>渡口收费从20元降至12元，降幅为40%。</p>`,
  description: null,
}

describe("同一原文的阅读证据", () => {
  const material = roundupMaterial(entry)!
  const event = groundedRoundupEvent(
    material,
    "林春明教授离世",
    { subject: "林春明教授", action: "离世", anchor, recurring: false, occurrence: null },
    [],
  )!
  it("保存逐字位置并复用独有数字，仅以完整对照原文支持保留判断", () => {
    const quote = "渡口收费从20元降至12元，降幅为40%。"
    const value = readingEvidence(material, event, null, {
      kind: "development",
      quotes: [quote],
      headline: "收费从20元降至12元",
    })
    const fact = value.quotes[0]!
    expect(material.excerpt.slice(fact.start, fact.end)).toBe(quote)
    expect(value.headline).toBe("收费从20元降至12元")
    expect(independentReadingFact(value, "渡口收费降幅12%。")).toBe(true)
    expect(independentReadingFact(value, quote)).toBe(false)
    expect(
      readingEvidence(material, event, null, {
        kind: "analysis",
        quotes: ["正文中不存在的40%"],
        headline: null,
      }).kind,
    ).toBe("unassessed")
  })
  it("同名人物的另一日期、没有发行机构的回忆以及否认不会复用事件身份", () => {
    const key = corroboratedEventIdentity(event, ["北岸大学"], at)
    expect(key).toBeTruthy()
    expect(corroboratedEventIdentity(event, [], at)).toBeUndefined()
    expect(corroboratedEventIdentity(event, ["北岸大学"], "2026-04-08T00:00:00Z")).toBeUndefined()
    expect(
      corroboratedEventIdentity(
        {
          ...event,
          anchor: { ...event.anchor, text: "北岸大学公告，林春明教授并未于3月8日离世。" },
        },
        ["北岸大学"],
        at,
      ),
    ).toBeUndefined()
    expect(
      corroboratedEventIdentity(
        { ...event, anchor: { ...event.anchor, text: anchor.replace("3月8日", "3月7日") } },
        ["北岸大学"],
        at,
      ),
    ).not.toBe(key)
  })
  it("卡内同文对比使用完整文字、原有链接和日期，图像、不同数值及纯问候保持独立", () => {
    const same = roundupMaterial({ ...entry, id: "other", url: "https://example.com/news" })
    expect(material.exactKey).toBeTruthy()
    expect(same?.exactKey).toBe(material.exactKey)
    expect(
      roundupMaterial({ ...entry, content: entry.content!.replace("12元", "13元") })?.exactKey,
    ).not.toBe(material.exactKey)
    expect(roundupMaterial({ ...entry, imageCount: 1 })?.exactKey).toBeUndefined()
    expect(roundupMaterial({ ...entry, content: "感谢分享" })?.exactKey).toBeUndefined()
  })
})

import { describe, expect, it } from "vitest"
import { z } from "zod"

import {
  groundedRoundupEvent,
  matchesRoundupEvent,
  nativeRoundupEventSchema,
  roundupEventSchema,
  roundupMaterial,
} from "./content-roundup-evidence"
import type { SourceEntry } from "./folo"
import { sourceText } from "./service"

const release = "https://www.bls.gov/news.release/archives/empsit_12042026.htm"
const nextRelease = "https://www.bls.gov/news.release/archives/empsit_01082027.htm"
function entry(content: string): SourceEntry {
  return {
    id: "a",
    sourceKey: "feed/test",
    title: "经济观察",
    description: null,
    publishedAt: "2026-12-04T12:00:00Z",
    url: "https://www.bls.gov/test",
    read: false,
    content,
  }
}
function link(url = release) {
  return `<a href="${url}">本期就业公告</a>`
}
const title = "就业月报解读"
type Native = ReturnType<typeof nativeRoundupEventSchema.parse>
function prove(
  html: string,
  original: Native["original"],
  args: Partial<Omit<Native, "original">> = {},
  entities: string[] = [],
) {
  const p = roundupEventSchema.parse({
    original,
    report: null,
    occurrence: null,
    sameEvent: null,
    recurring: false,
    ...args,
  })
  return groundedRoundupEvent(roundupMaterial(entry(html)), title, p, entities)
}
function reportEvent(html: string, occurrence: string | null, url = release) {
  return prove(
    html,
    { subject: "统计局", action: "发布", anchor: sourceText(html) },
    { recurring: true, occurrence, report: { kind: "link", url } },
  )
}
const binding = (proof: NonNullable<ReturnType<typeof prove>>) => ({
  name: proof.name,
  occurrence: proof.occurrence,
  reportKey: proof.report?.key,
})

describe("以原文及发布机关报告核对事件", () => {
  it("跨语引用按完整词定位第一人称，要求署名且原文位置唯一", () => {
    const anchor = "In 2014, I flew to Osaka to meet the board."
    const original = { subject: "I", action: "flew to Osaka", anchor }
    const source = `A good read. Dana Lee: ${anchor}`
    const proof = prove(source, original, {}, ["Dana Lee"])
    expect(proof?.subject.start).toBe(source.indexOf("I flew"))
    const embedded = `A good read<hr><div>Dana Lee: ${anchor}</div>`
    expect(prove(embedded, original, {}, ["Dana Lee"])?.subject.start).toBe(
      sourceText(embedded).indexOf("I flew"),
    )
    expect(prove(`A good readNotDana Lee: ${anchor}`, original, {}, ["Dana Lee"])).toBeNull()
    expect(prove(source, original, {}, ["Another Person"])).toBeNull()
    expect(prove(anchor, original, {}, ["Dana Lee"])).toBeNull()
    expect(prove(`Dana Lee: ${anchor} ${anchor}`, original, {}, ["Dana Lee"])).toBeNull()
    const twice = "In 2014, I flew to Osaka where I met the board."
    expect(prove(`Dana Lee: ${twice}`, { ...original, anchor: twice }, {}, ["Dana Lee"])).toBeNull()
  })

  it("跨语言正文、动作与主体均用原文的半开区间定位，中文只用作显示", () => {
    const en = "The project team started moving the service to a new host."
    const html = `<p>开头 🌏 ${"测试正文".repeat(320)}</p><blockquote>${en}</blockquote>`
    const o = { anchor: en, subject: "The project team", action: "started moving the service" }
    const proof = prove(html, o)!
    for (const part of [proof.anchor, proof.subject, proof.action])
      expect(sourceText(html).slice(part.start, part.end)).toBe(part.text)
    expect(proof.anchor.start).toBe(sourceText(html).indexOf(en))
    expect(prove(html, { ...o, action: "表示团队正在迁移服务" })).toBeNull()
    expect(prove(html, { ...o, subject: "项目团队" })).toBeNull()
    expect(prove(html, { ...o, anchor: en.replace("new host", "old host") })).toBeNull()
    expect(prove(en + en, o)).toBeNull()
    expect(prove(html, { ...o, anchor: `开头 […] ${en}` })).toBeNull()
  })
  it("严格协议保留原语种空格与数字，改写的翻译和缺少的图片不能取证", () => {
    const html = "统计局公布 11 月岗位减少 6000 个。"
    const o = { anchor: html, subject: "统计局", action: "公布 11 月岗位减少 6000 个" }
    expect(prove(html, o)).toBeTruthy()
    expect(prove(html, { ...o, action: o.action.replace("11 月", "11月") })).toBeNull()
    expect(prove(html, { ...o, action: o.action.replace("6000", "600") })).toBeNull()
    const source = { ...entry("见配图"), imageCount: 1, context: { images: "missing" as const } }
    expect(roundupMaterial(source)).toBeUndefined()
  })
  it("同一固定原报告可连接有期次的公告与未写期次的解读，保留各自原话", () => {
    const source = reportEvent(`统计局发布11月数据，详见${link()}。`, "11月")!
    const html = `经济学家讨论${link()}对利率决策的影响。`
    const analyst = prove(
      html,
      { subject: "经济学家", action: "讨论", anchor: sourceText(html) },
      { recurring: true, report: { kind: "link", url: release } },
    )!
    expect(analyst.occurrence).toBeNull()
    expect(matchesRoundupEvent(analyst, title, binding(source))).toBe(true)
    expect(matchesRoundupEvent(source, title, binding(analyst))).toBe(true)
    expect(
      matchesRoundupEvent(analyst, title, { name: source.name, occurrence: source.occurrence }),
    ).toBe(false)
    const adjacent = reportEvent(`统计局发布12月数据，详见${link()}。`, "12月")!
    expect(matchesRoundupEvent(adjacent, title, binding(source))).toBe(false)
    const otherId = reportEvent(
      `统计局发布11月数据，详见${link(nextRelease)}。`,
      "11月",
      nextRelease,
    )!
    expect(matchesRoundupEvent(otherId, title, binding(source))).toBe(false)
    expect(reportEvent(`统计局发布新数据，对照上期的${link()}。`, null)).toBeNull()
    expect(reportEvent(`统计局发布新数据。另一报告见${link()}。`, null)).toBeNull()
    expect(
      reportEvent(
        `统计局发布新数据，参考${link("/news.release/archives/empsit_12042026.htm")}。`,
        null,
      )?.report?.key,
    ).toBe(release)
  })
  it.each([
    "https://www.bls.gov",
    "https://www.bls.gov/news.release/empsit.nr0.htm",
    "https://www.bls.gov/news.release/latest/12042026.htm",
    "https://news.example/release/str-12042026",
    "https://bls.gov.other.example/news.release/archives/empsit_12042026.htm",
  ])("普通新闻、首页或滚动入口不能替报告定位 %s", (url) => {
    expect(reportEvent(`统计局发布本月数据，见${link(url)}。`, null, url)).toBeNull()
  })
  it("同发行机关及完整文号才匹配，相邻期、不同机构、未注明发布关系均拒绝", () => {
    const proveNumber = (
      issuer: string,
      code: string,
      period: string | null,
      separator: string,
    ) => {
      const html = `数据中心解读${period ?? ""}就业数据，${issuer}${separator}${code}。`
      return prove(
        html,
        { subject: "数据中心", action: "解读", anchor: html },
        { recurring: true, occurrence: period, report: { kind: "bulletin", issuer, code } },
      )
    }
    const a = proveNumber("北望统计局", "BW-2026-11", "11月", "公告编号：")!
    const b = proveNumber("北望统计局", "BW-2026-11", null, "公告编号：")!
    expect(matchesRoundupEvent(b, title, binding(a))).toBe(true)
    for (const [issuer, code] of [
      ["北望统计局", "BW-2026-12"],
      ["南岭统计局", "BW-2026-11"],
    ]) {
      const other = proveNumber(issuer!, code!, null, "公告编号：")!
      expect(matchesRoundupEvent(other, title, binding(a))).toBe(false)
    }
    expect(proveNumber("北望统计局", "BW-2026-11", null, "的研究员今天观察到")).toBeNull()
    expect(proveNumber("北望统计局", "RPT-001", null, "公告编号：")).toBeNull()
    const h = "研究员解读就业数据，南岭北望统计局公告编号：BW-2026-11。"
    expect(
      prove(
        h,
        { subject: "研究员", action: "解读", anchor: h },
        { recurring: true, report: { kind: "bulletin", issuer: "北望统计局", code: "BW-2026-11" } },
      ),
    ).toBeNull()
    expect(matchesRoundupEvent({ ...b, recurring: false, report: null }, title, binding(b))).toBe(
      false,
    )
    const html = "数据中心解读这份非农报告。新闻资料此前讨论了11月市场趋势。"
    const o = { subject: "数据中心", action: "解读", anchor: "数据中心解读这份非农报告。" }
    expect(prove(html, o, { recurring: true, occurrence: "11月" })).toBeNull()
    expect(prove(html, o, { recurring: true })).toBeNull()
  })
})

// 从实际提交的 Zod 输出检查嵌套结构，防止整批分类在模型入口被拒绝。
it("生成模型支持的报告凭据联合并拒绝混用字段", () => {
  const selector = nativeRoundupEventSchema.shape.report.unwrap()
  const schema = z.toJSONSchema(selector)
  expect(schema.anyOf).toHaveLength(2)
  expect(schema).not.toHaveProperty("oneOf")
  expect(selector.safeParse({ kind: "link", url: release, issuer: "BLS" }).success).toBe(false)
})

import { describe, expect, it } from "vitest"

import type { GroundedRoundupEvent } from "./content-roundup-evidence"
import { recoverReleaseEvidence } from "./content-roundup-recovery"

const acquirer = "Northstar Labs"
const action = "完成收购 SolarGrid Systems"
const title = `${acquirer} ${action}`
const quote = `${title}，交易编号 MNA-2026-SG71，双方已于今日签署交割文件。`
function article(title: string, text: string) {
  // 正文位置与线上材料一样使用 UTF-16，调用方可显式撤掉正文完整性凭据。
  return {
    title,
    id: "example",
    sourceKey: "feed/press",
    publishedAt: "2026-12-07T09:10:00Z",
    url: "https://example.org/news",
    read: false,
    description: null,
    roundupMaterial: {
      version: "version",
      exactKey: "text",
      excerpt: text,
      spans: [{ start: 0, end: text.length }],
    },
  }
}
function proof(text: string, actor: string, verb: string): GroundedRoundupEvent {
  const literal = (s: string) => ({
    text: s,
    start: text.indexOf(s),
    end: text.indexOf(s) + s.length,
  })
  return {
    name: actor + verb,
    anchor: literal(text),
    subject: literal(actor),
    action: literal(verb),
    report: null,
    occurrence: null,
    recurring: false,
  }
}
const entities = (name: string) => [{ kind: "organization" as const, id: "org", name }]
const root = article(title, quote)
const evidence = proof(quote, acquirer, action)
const report = article(`${title}，交割公告已发出`, `公司发布公告：${quote}行业协会另附人员安排。`)
describe("无需模型的待判原文核对", () => {
  it("独立案例的逐字交易公告、交易号、买方、对象与交割阶段共同成立", () => {
    const x = recoverReleaseEvidence(root, report, evidence, entities(acquirer))
    expect(x).toMatchObject({
      shared: ["MNA-2026-SG71"],
      method: "identified_announcement",
      reading: { kind: "unassessed" },
    })
    expect(report.roundupMaterial.excerpt.slice(x!.proof.anchor.start, x!.proof.anchor.end)).toBe(
      quote,
    )
  })
  it.each([
    ["相邻公告", title, quote.replace("SG71", "SG72")],
    ["同号但不同统计期", title, `${quote}本篇属于下一个月度统计报告。`],
    ["同时引用新旧公告", title, `${quote}当日另附交易编号 MNA-2026-SG72，双方已签字。`],
    ["编号只有前缀一样", title, quote.replace("SG71", "SG710")],
    ["不同发行或统计期", title, quote.replace("2026", "2025")],
    ["收购批准和交割", title.replace("完成收购", "获批收购"), quote],
    ["同机构不同对象", title.replace("SolarGrid Systems", "SolarCorp"), quote],
    ["只见主题", "Northstar Labs 交易进展", quote],
    ["仅通用声明", title, `${title}，交易编号 MNA-2026-SG71。公司表示目前运营正常。`],
    ["澄清转述", title, `${quote}公司澄清上述报道有误。`],
    ["分析引用", title, `${quote}记者专栏独家分析投资风险。`],
  ])("%s继续待判", (_, headline, text) => {
    expect(
      recoverReleaseEvidence(root, article(headline, text), evidence, entities(acquirer)),
    ).toBeUndefined()
  })
  it("跨期、仅预览或媒体未完备、存档坐标失效继续待判", () => {
    expect(
      recoverReleaseEvidence(root, report, { ...evidence, recurring: true }, entities(acquirer)),
    ).toBeUndefined()
    expect(
      recoverReleaseEvidence(
        root,
        report,
        { ...evidence, anchor: { ...evidence.anchor, start: 1 } },
        entities(acquirer),
      ),
    ).toBeUndefined()
    expect(
      recoverReleaseEvidence(
        root,
        { ...report, roundupMaterial: { ...report.roundupMaterial, exactKey: "" } },
        evidence,
        entities(acquirer),
      ),
    ).toBeUndefined()
  })
  it("不依赖 Aztec 名称的开源发布，保留新增声明并拒绝通用对象、版本、历史及对象相同的其他发行方", () => {
    const release = (actor: string, product: string, what = "") => {
      const headline = `${actor} 开源 ${product}`
      const sentence = `${actor} 已完全开源协议 ${product}。`
      return article(headline, `${sentence}${actor} 表示，TST820 与 vault.dev 均已测试。${what}`)
    }
    const org = "Kepler Labs",
      object = "Nebula",
      original = release(org, object)
    const s = `${org} 已完全开源协议 ${object}。`
    // 起点使用较窄的原语种动作，仍须和已保存原文逐字一致。
    const known = proof(s, org, `开源协议 ${object}`)
    expect(
      recoverReleaseEvidence(
        original,
        release(org, object, "vault.dev 发帖称，平台仍将维护旧网关。"),
        known,
        entities(org),
      ),
    ).toMatchObject({ method: "open_source_announcement", reading: { kind: "development" } })
    // 仅致谢、已有事实的改写和完全相同的转述都不更新主卡标题。
    for (const suffix of [
      "vault.dev 发帖称，感谢大家的关心。",
      "vault.dev 发帖称，系统正常运行。",
      "",
    ]) {
      const old = release(org, object, "原通告称平台运行正常。")
      const result = recoverReleaseEvidence(old, release(org, object, suffix), known, entities(org))
      expect(result?.reading.kind).toBe("unassessed")
      expect(result?.reading.headline).toBeUndefined()
    }
    for (const candidate of [
      release("Zephyr Labs", object),
      release(org, "NebulaSDK"),
      release(org, object, "该版本为上季度测试版。"),
      release(org, object, "这是一次回顾。"),
      article(original.title, s),
    ])
      expect(recoverReleaseEvidence(original, candidate, known, entities(org))).toBeUndefined()
    const generic = release(org, "SDK")
    expect(
      recoverReleaseEvidence(
        generic,
        generic,
        proof(`${org} 已完全开源协议 SDK。`, org, "开源协议 SDK"),
        entities(org),
      ),
    ).toBeUndefined()
  })
})

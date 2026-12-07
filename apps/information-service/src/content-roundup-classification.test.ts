import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it } from "vitest"

import type { ContentAutomationPolicy } from "./content-automation-policy"
import type { ContentRoundupClassification } from "./content-roundup-classification"
import { ContentRoundupProfiles } from "./content-roundup-classification"
import { roundupEventSeed, roundupMaterial } from "./content-roundup-evidence"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"
import type { SourceEntry } from "./folo"

const now = Date.parse("2026-11-17T12:00:00Z")
const anchor = "北望大学校务会投票通过了新校长提名。"
const cached = new Map<string, SourceEntry>()
const original = (id: string, patch: Partial<ContentTagEntry> = {}): ContentTagEntry => {
  const source: SourceEntry = {
    sourceKey: "feed/news",
    id,
    title: id,
    description: null,
    url: `https://example.com/${id}`,
    read: false,
    publishedAt: new Date(now).toISOString(),
    ...patch,
    content: patch.content ?? anchor,
  }
  cached.set(`${source.sourceKey}/${source.id}`, source)
  return source
}
const classification: ContentRoundupClassification = {
  topic: "北望大学校长换届",
  event: { subject: "北望大学", action: "投票通过", anchor, recurring: false, occurrence: null },
  section: "校务会投票",
  people: ["李明"],
  organizations: ["北望大学", " 北望大学 "],
}
const narrow = [{ id: null, name: "校务会通过提名" }]
const connections: DatabaseSync[] = []
afterEach(() => connections.splice(0).forEach((db) => db.close()))
function setup(policy?: ContentAutomationPolicy) {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  const state = { owner: "alpha" }
  return {
    db,
    state,
    tags: new ContentTagStore(
      db,
      () => state.owner,
      policy,
      (source, id) => cached.get(`${source}/${id}`) ?? null,
    ),
  }
}

describe("汇总归属独立于原文的窄标签", () => {
  it("镜像与恢复的旧指纹复用主题、章节和实体，显式无主题与未处理的旧版本有别", () => {
    const { db, tags } = setup()
    const article = original("vote")
    const old = original("legacy")
    tags.enqueue([old], now)
    tags.finish(tags.claim(now)[0]!, [{ id: null, name: classification.topic! }])
    const fineId = tags.query([old])[0]!.labels[0]!.id
    const topicId = roundupEventSeed(
      "alpha",
      article.url!,
      roundupMaterial(cached.get(`${article.sourceKey}/${article.id}`)!)!.version,
      classification.topic!,
    ).id
    expect(topicId).not.toBe(fineId)
    tags.enqueue([article], now)
    tags.finish(tags.claim(now)[0]!, narrow, classification)
    const mirror = { ...article, sourceKey: "list/mirror" }
    expect(tags.enqueue([mirror], now)[0]).toMatchObject({
      status: "ready",
      labels: [
        { name: narrow[0]!.name },
        { name: "李明", kind: "person" },
        { name: "北望大学", kind: "organization" },
      ],
    })
    expect(tags.query([article])[0]!.labels).toEqual(tags.query([mirror])[0]!.labels)
    expect(db.prepare("SELECT topic_id, section FROM content_tag_roundup_profiles").all()).toEqual([
      { topic_id: topicId, section: classification.section },
    ])
    expect(
      db.prepare("SELECT count(*) AS count FROM content_tag_members WHERE item_id='vote'").get()
        ?.count,
    ).toBe(2)
    const changed = [article, mirror].map((entry) => ({ ...entry, title: "周报" }))
    tags.enqueue(changed, now)
    tags.finish(tags.claim(now)[0]!, narrow, { ...classification, topic: null, section: null })
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM content_tag_roundup_profiles WHERE topic_id IS NULL",
        )
        .get()?.count,
    ).toBe(1)
    tags.enqueue([article, mirror], now)
    expect(tags.claim(now)).toEqual([])
    expect(tags.query([article])[0]!.status).toBe("ready")
    expect(tags.query([article])[0]!.labels).toEqual(tags.query([mirror])[0]!.labels)
  })

  it("迟到的付费回复、只含来源链接的引用和客户端截段都无法给旧正文建立事件凭据", () => {
    const { tags, db } = setup()
    const source = { ...original("followup"), content: anchor }
    tags.prefetchUnread([source], now)
    const job = tags.claim(now)[0]!
    tags.observeRoundupOriginal({ ...source, content: `${anchor}投票已推迟至下周。` })
    tags.finish(job, narrow, classification)
    expect(tags.query([source])[0]).toMatchObject({ status: "ready", roundupState: "pending" })
    const post = {
      ...source,
      id: "quoted",
      url: "https://x.com/news/status/990",
      content:
        '<p>北望大学校务会投票通过了新校长提名。</p><a href="https://x.com/news/status/991">引用原帖</a>',
    }
    tags.prefetchUnread([post], now)
    tags.finish(tags.claim(now)[0]!, narrow, classification)
    const sliced = { ...source, id: "slice", url: "https://example.com/slice", content: anchor }
    tags.enqueue([sliced], now)
    tags.finish(tags.claim(now)[0]!, narrow, classification)
    expect(tags.query([post, sliced]).every((row) => row.roundupState === "pending")).toBe(true)
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM content_tag_roundup_profiles WHERE topic_id IS NOT NULL",
        )
        .get()?.n,
    ).toBe(0)
  })

  it("过期的任务不能写入新版本，同波写入失败回滚全部资料与标签", () => {
    const { db, tags } = setup()
    const entry = original("first")
    tags.enqueue([entry], now)
    const stale = tags.claim(now)[0]!
    // 仅替换文章链接时正文指纹不变，旧身份返回的归属也不能套用。
    tags.enqueue([{ ...entry, url: "https://example.com/replacement" }, original("second")], now)
    tags.finish(stale, narrow, classification)
    const jobs = tags.claim(now)
    expect(jobs).toHaveLength(2)
    db.exec(`CREATE TRIGGER fail_roundup_test BEFORE INSERT ON content_tag_roundup_profiles
      WHEN NEW.identity_key='https://example.com/second' BEGIN SELECT RAISE(ABORT,'injected'); END`)
    expect(() =>
      tags.finishWave(jobs.map((job) => ({ job, labels: narrow, roundup: classification }))),
    ).toThrow("injected")
    expect(
      db.prepare("SELECT count(*) AS count FROM content_tag_roundup_profiles").get()?.count,
    ).toBe(0)
    expect(db.prepare("SELECT count(*) AS count FROM content_tag_members").get()?.count).toBe(0)
    expect(tags.query([entry])[0]!.status).toBe("running")
  })

  it("付费后暂停时不展示或召回，恢复规则后直接从缓存发布", () => {
    let enabled = true
    const policy: ContentAutomationPolicy = {
      version: () => String(enabled),
      allows: () => enabled,
      allowsPublished: () => true,
      allowsPair: () => false,
      allowsGroup: () => false,
      allowsPublishedGroup: () => false,
      canHide: () => false,
    }
    const { tags } = setup(policy)
    const entry = original("vote")
    tags.enqueue([entry], now)
    const job = tags.claim(now)[0]!
    enabled = false
    tags.finish(job, narrow, classification)
    expect(tags.query([entry])[0]).toMatchObject({ status: "missing", labels: [] })
    const next = [{ ...job, entry: original("李明") }]
    expect(tags.roundupCandidates(next, now)).toEqual([])
    enabled = true
    expect(tags.claim(now)).toEqual([])
    expect(tags.query([entry])[0]!.labels).toHaveLength(3)
    expect(tags.roundupCandidates(next, now)[0]?.topic).toBe(classification.topic)
  })

  it("按实体与词项跨标题召回，隔离不同账号、未来材料、超窗已读及无归属简报", () => {
    const { tags, state } = setup()
    const old = now - 3 * 24 * 60 * 60_000
    const past = original("旧任命", { publishedAt: new Date(old).toISOString() })
    const future = original("未来报道", { publishedAt: new Date(now + 60_000).toISOString() })
    const good = original("首轮表决")
    tags.enqueue([past, future, good, original("简报")], now + 60_000)
    for (const job of tags.claim(now + 60_000))
      tags.finish(job, narrow, {
        ...classification,
        topic:
          job.entry.id === "简报"
            ? null
            : job.entry.id === good.id
              ? classification.topic
              : job.entry.id,
      })
    tags.enqueue([{ ...past, read: true }], now)
    state.owner = "beta"
    tags.enqueue([original("别的账号")], now)
    tags.finish(tags.claim(now)[0]!, narrow, { ...classification, topic: "别的账号" })
    tags.enqueue([original("李明披露其他证据")], now)
    const foreignJobs = tags.claim(now)
    state.owner = "alpha"
    expect(tags.roundupCandidates(foreignJobs, now)).toEqual([])
    tags.enqueue([original("李明披露其他证据")], now)
    expect(tags.roundupCandidates(tags.claim(now), now)).toEqual([
      {
        id: expect.any(String),
        occurrence: null,
        basis: expect.objectContaining({ sourceKey: good.sourceKey, itemId: good.id }),
        topic: classification.topic,
        sections: [classification.section],
        examples: [{ title: good.title, description: anchor, publishedAt: good.publishedAt }],
      },
    ])
  })

  it("电头日期不能代替统计期，正文明确写出的同一天仍可作为事件证据", () => {
    const { tags } = setup()
    const excerpt = "青山交易所发布了成交量数据"
    const period = "12 月 4 日"
    const prefix = `某报消息，${period}，据官方公告，`
    const samples = [`${prefix}${excerpt}。`, `${prefix}${excerpt}，统计期截至 ${period}。`]
    for (const [i, content] of samples.entries()) {
      const item = original(`成交量-${i}`, { content })
      tags.enqueue([item], now)
      tags.finish(tags.claim(now)[0]!, narrow, {
        ...classification,
        topic: "交易所成交量",
        event: {
          subject: "青山交易所",
          action: "发布了成交量数据",
          anchor: excerpt,
          recurring: true,
          occurrence: period,
        },
      })
      expect(tags.query([item])[0]?.roundupState).toBe(i === 0 ? "pending" : "event")
    }
  })

  it("核对中文与数字的排版空格，仍拒绝改动原文数字的引文", () => {
    const { tags } = setup()
    const content = "统计局公布 11 月数据，就业岗位减少 6000 个。"
    for (const [i, count] of ["6000", "600"].entries()) {
      const item = original(`就业-${i}`, { content })
      tags.enqueue([item], now)
      tags.finish(tags.claim(now)[0]!, narrow, {
        ...classification,
        topic: "就业月报",
        event: {
          subject: "统计局",
          action: `公布11月数据，就业岗位减少${count}个`,
          anchor: content,
          recurring: true,
          occurrence: "11月",
        },
      })
      expect(tags.query([item])[0]?.roundupState).toBe(i === 0 ? "event" : "pending")
    }
  })

  it("两个无信息标题仅通过原文中的编号召回事件，召回本身不会新增成员", () => {
    const { tags } = setup()
    const quote = "XQ703 海上研究站发布最新测量报告。"
    const first = original("hello", { content: quote })
    tags.enqueue([first], now)
    tags.finish(tags.claim(now)[0]!, narrow, {
      topic: "海上研究站公布测量报告",
      event: {
        subject: "海上研究站",
        action: "发布",
        anchor: quote,
        recurring: false,
        occurrence: null,
      },
      section: null,
      people: [],
      organizations: [],
    })
    const second = original("world", { content: "现场记者记录了 XQ703 的观测经过。" })
    tags.enqueue([second], now)
    expect(tags.roundupCandidates(tags.claim(now), now)).toMatchObject([
      { topic: "海上研究站公布测量报告", examples: [{ description: quote }] },
    ])
    expect(tags.query([second])[0]?.roundupState).not.toBe("event")
  })

  it("有原文却无法确定所指事件时保持待判，已明确没有事件的闲聊可单独区分", () => {
    const { tags } = setup()
    const states = [true, false, undefined]
    for (const [index, needsEvidence] of states.entries()) {
      const article = original(`uncertain-${index}`, { content: "我也看到了这次讨论。" })
      tags.enqueue([article], now)
      tags.finish(tags.claim(now)[0]!, narrow, {
        topic: null,
        section: null,
        event: null,
        needsEvidence,
        people: [],
        organizations: [],
      })
      expect(tags.query([article])[0]?.roundupState).toBe(
        needsEvidence === false ? "none" : "pending",
      )
    }
    const conflicted = original("conflicted")
    tags.enqueue([conflicted], now)
    tags.finish(tags.claim(now)[0]!, narrow, { ...classification, needsEvidence: true })
    expect(tags.query([conflicted])[0]?.roundupState).toBe("pending")
  })

  it("候选上限适用于不同主题，同一主题的镜像不会占用两条示例", () => {
    const { tags } = setup()
    for (let index = 0; index < 26; index++) {
      const article = original(`提案${index}`)
      tags.enqueue([article, { ...article, sourceKey: "list/mirror" }], now)
      tags.finish(tags.claim(now)[0]!, narrow, { ...classification, topic: article.title })
    }
    tags.enqueue([original("李明")], now)
    const candidates = tags.roundupCandidates(tags.claim(now), now)
    expect(candidates).toHaveLength(24)
    expect(new Set(candidates.map((candidate) => candidate.topic)).size).toBe(24)
    expect(candidates.every(({ examples }) => examples.length === 1)).toBe(true)
  })
})

// 用真实存储入口验证跨波次报告引用；只有目标仍绑定到提供给分类器的原文时才允许入组。
it.each(["有效", "原文已更正", "不同文号", "缺少文号", "同号跨期"] as const)(
  "未明示期次的解读跨波入组：%s",
  (kind) => {
    const { tags, db } = setup()
    const issuer = "北望统计局",
      code = "BW-2026-11"
    const topic = "北望就业月报"
    const make = (
      id: string,
      subject: string,
      action: string,
      period: string | null,
      number: string | null,
    ) => {
      const content = `${subject}${action}${period ?? ""}就业数据${number ? `，${issuer}公告编号：${number}` : ""}。`
      const article = original(id, { title: "北望就业月报", content })
      const profile = {
        topic,
        section: id,
        people: [],
        organizations: [issuer],
        event: {
          native: true,
          subject,
          action,
          anchor: content,
          recurring: true,
          occurrence: period,
          report: number ? { kind: "bulletin" as const, issuer, code: number } : null,
        },
      }
      return { article, profile }
    }
    const primary = make("announce", "就业调查处", "发布", "11月", code)
    tags.enqueue([primary.article], now)
    tags.finish(tags.claim(now)[0]!, narrow, primary.profile)
    const analyst = make(
      "response",
      "北望银行",
      "分析",
      kind === "同号跨期" ? "12月" : null,
      kind === "缺少文号" ? null : kind === "不同文号" ? "BW-2026-12" : code,
    )
    tags.enqueue([analyst.article], now)
    const job = tags.claim(now)[0]!
    const target = tags.roundupCandidates([job], now)[0]!
    if (kind === "有效") {
      const withoutWords = new ContentRoundupProfiles(db, () => [])
      expect(
        withoutWords
          .candidates("alpha", [job], now, 48 * 3600_000, () => true)
          .map((item) => item.id),
      ).toEqual([target.id])
    }
    expect(target.reportKey).toBe("bulletin:北望统计局:BW-2026-11")
    if (kind === "原文已更正")
      tags.observeRoundupOriginal({
        ...primary.article,
        content: "北望统计局撤回更正，将重新发布。",
      })
    tags.finish(
      job,
      narrow,
      { ...analyst.profile, event: { ...analyst.profile.event, sameEvent: target.id } },
      { id: target.id!, name: target.topic, basis: target.basis },
    )
    const saved = db
      .prepare(
        "SELECT p.*,i.item_id FROM content_tag_roundup_profiles p JOIN content_tag_items i USING(owner_id,identity_key,fingerprint) ORDER BY i.item_id",
      )
      .all()
    expect(saved[1]?.event_state).toBe(kind === "有效" ? "event" : "pending")
    if (kind === "有效") {
      expect(saved[1]?.topic_id).toBe(saved[0]?.topic_id)
      expect(saved[1]?.event_occurrence).toBeNull()
      const ev = JSON.parse(String(saved[1]!.event_evidence))
      expect(ev.action.text).toBe("分析")
      expect(ev.report.text).toBe("北望统计局公告编号：BW-2026-11")
      expect(ev.root.version).toBe(saved[0]?.event_material_version)
    }
  },
)

// 升级时沿用旧卡及读态，只有自然读到官方正文才补坐标，禁止由无原文动作的旧画像扩张成员。
it("旧摘录自然补齐位置时保留同版本标签，缺位置的历史画像不能为新文章认组", () => {
  const { tags, db } = setup()
  const primary = original("older-evidence")
  tags.enqueue([primary], now)
  tags.finish(tags.claim(now)[0]!, narrow, classification)
  const before = db
    .prepare("SELECT status,attempt,read_state,fingerprint FROM content_tag_items WHERE item_id=?")
    .get(primary.id)
  db.prepare(
    "UPDATE content_tag_items SET payload=json_remove(payload,'$.roundupMaterial.spans') WHERE item_id=?",
  ).run(primary.id)
  db.exec("UPDATE content_tag_roundup_profiles SET event_evidence=NULL")
  tags.observeRoundupOriginal({ ...primary, description: null, content: primary.content ?? null })
  expect(
    db
      .prepare(
        "SELECT json_array_length(json_extract(payload,'$.roundupMaterial.spans')) n FROM content_tag_items WHERE item_id=?",
      )
      .get(primary.id)?.n,
  ).toBe(1)
  expect(
    db
      .prepare(
        "SELECT status,attempt,read_state,fingerprint FROM content_tag_items WHERE item_id=?",
      )
      .get(primary.id),
  ).toEqual(before)
  expect(tags.query([primary])[0]?.roundupState).toBe("event")
  const next = original("later-evidence")
  tags.enqueue([next], now)
  expect(tags.roundupCandidates(tags.claim(now), now)).toEqual([])
})

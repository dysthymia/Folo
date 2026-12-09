import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import type { AutomationRule, ConditionSet } from "@follow/information-core"
import { join } from "pathe"
import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ArticleRecordWrite } from "./article-records-journal"
import { legacyRevision, readingView } from "./content-roundup-attention"
import type { ContentRoundupClassification } from "./content-roundup-classification"
import type { ContentRoundup } from "./content-roundups"
import type { ContentTagEntry } from "./content-tags"
import { ContentUnreadPrefetch } from "./content-unread-prefetch"
import type { Source } from "./folo"
import { activateRuleSchedule } from "./processing-rule-scope"
import { ProcessingTrial } from "./processing-trial"
import { Store } from "./store"

const stores: Store[] = []
const directories: string[] = []
const scope = (...value: string[]): ConditionSet => ({
  anyOf: [{ allOf: [{ field: "source_id", operator: "in", value }] }],
})
const all = { all: true } as const
const rule = (
  id: string,
  when: ConditionSet = all,
  candidates: ConditionSet = all,
): AutomationRule => ({
  id,
  name: id,
  ownerId: "owner",
  enabled: true,
  version: 1,
  order: 0,
  executionLocation: "processing_service",
  when,
  actions: [{ type: "group_entries", engine: "content", scope: candidates }],
})

function setup(rules = [rule("roundup")], path = ":memory:") {
  const store = new Store(path)
  stores.push(store)
  store.bindOwner("owner")
  store.replaceSources(
    ["a", "b", "c", "d"].map((id) => ({
      key: `feed/${id}`,
      id,
      title: `来源 ${id}`,
      kind: "feed",
      category: null,
      view: 0,
    })),
  )
  const publish = (rules: AutomationRule[]) => {
    const draft = store.automation.draft()
    const saved = store.automation.saveDraft(
      {
        ...draft.config,
        formatVersion: 5,
        rules: rules.map((value, order) => ({ ...value, order })),
      },
      draft.revision,
    )
    store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
    activateRuleSchedule(store)
  }
  publish(rules)
  // 夹具在这里模拟已核实的事件引用，可显式传入不同身份覆盖同名事件。
  const eventGroup = (name: string, identity = name) => ({
    id: `cte_${createHash("sha256").update(`fixture:${identity}`).digest("hex").slice(0, 24)}`,
    name,
  })
  const add = (
    id: string,
    source: string,
    labels = ["轨道飞行试验"],
    values: Partial<ContentTagEntry> = {},
    roundup?: ContentRoundupClassification | null,
    identity?: string,
  ) => {
    // 用真实入库的简短原文模拟已经完成的事件分类；null 专门模拟升级前只有细标签的记录。
    const topic = roundup === null ? null : roundup ? roundup.topic : labels[0]!
    const subject = topic?.slice(0, 2) ?? ""
    const action = topic?.slice(2) ?? ""
    const anchor = `${topic}。相关部门公布了最新消息。`
    const profile =
      roundup === null
        ? undefined
        : {
            section: null,
            people: [],
            organizations: [],
            ...roundup,
            topic,
            event: topic ? { subject, action, anchor, recurring: false, occurrence: null } : null,
          }
    const entry = {
      id,
      sourceKey: `feed/${source}`,
      title: `原始标题 ${id}`,
      description: `<p>简介 ${id}</p>`,
      content: topic ? `<p>${anchor}资料编号 ${id}。</p>` : null,
      read: false,
      url: `https://example.org/${id}`,
      publishedAt: new Date(Date.now() - 30_000).toISOString(),
      ...values,
    }
    store.saveEntry({ ...entry, content: entry.content ?? null })
    store.contentTags.enqueue([entry])
    for (const job of store.contentTags.claim())
      store.contentTags.finish(
        job,
        labels.map((name) => ({ id: null, name })),
        profile,
        topic ? eventGroup(topic, identity) : undefined,
      )
    return entry
  }
  return { store, add, publish }
}

function acquisitionIngest(store: Store) {
  const actor = "Northstar Labs",
    action = "完成收购 SolarGrid Systems"
  const title = `${actor} ${action}`
  const anchor = `${title}，交易编号 MNA-2026-SG71，双方已于今日签署交割文件。`
  return (id: string, src: string, pending = false) => {
    const entry = {
      id,
      sourceKey: `feed/${src}`,
      title,
      content: `${anchor}另一位记者补充：${id}，目前仍需要阅读两边新闻。`,
      read: false,
      url: `https://press.example/${id}`,
      description: id,
      publishedAt: new Date(Date.now() - 30_000).toISOString(),
    }
    store.saveEntry(entry)
    store.contentTags.prefetchUnread([entry])
    const job = store.contentTags.claim()[0]!
    store.contentTags.finish(
      job,
      [{ id: null, name: title }],
      {
        topic: title,
        section: null,
        people: [],
        organizations: [actor],
        needsEvidence: pending,
        event: { anchor, subject: actor, action, recurring: false, occurrence: null },
      },
      { id: "cte_northstar_close", name: title },
    )
    return entry
  }
}

afterEach(async () => {
  // 删除临时库前等所有连接和已接收的旁路记录排空。
  await Promise.all(stores.splice(0).map((store) => store.close()))
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

describe("轻量主题汇总", () => {
  it("reads current and redirected snapshot IDs with the same receipts as opening each card", () => {
    const { store, add, publish } = setup()
    add("first", "a")
    add("second", "b")
    const [card] = store.contentRoundups.publishedItems()
    const alias = "ctr_a123"
    const db = (store as unknown as { db: DatabaseSync }).db
    db.prepare("INSERT INTO content_roundup_redirects VALUES(?,?,?)").run("owner", alias, card!.id)
    const ids = [card!.id, alias, "ctr_missing"]
    const compare = () => {
      const states = store.contentRoundups.snapshotReaderStates(ids)
      for (const id of ids) {
        const single = store.contentRoundups.readerState(id)
        expect(states.get(id)).toEqual(
          single
            ? { revision: single.revision, read: single.read, collected: single.collected }
            : undefined,
        )
      }
      return states
    }
    expect(compare().get(alias)?.read).toBe(false)
    store.contentRoundups.readerState(alias, {
      read: true,
      collected: true,
      revision: card!.revision,
    })
    expect(compare().get(card!.id)).toMatchObject({ read: true, collected: true })
    store.contentRoundups.readerState(card!.id, { read: false })
    expect(compare().get(alias)).toMatchObject({ read: false, collected: true })
    publish([])
    expect(compare().size).toBe(0)
  })
  it("后台优先复核新入库，已读旧卡保留身份，历史破损或超出规则的原文继续待判", () => {
    vi.useFakeTimers()
    const now = Date.UTC(2026, 11, 7, 9)
    vi.setSystemTime(now)
    const dir = mkdtempSync(join(tmpdir(), "roundup-local-recovery-"))
    directories.push(dir)
    const path = join(dir, "test.sqlite")
    const { store } = setup(
      [
        rule("news", scope("feed/a", "feed/b", "feed/c"), scope("feed/a", "feed/b", "feed/c")),
        {
          ...rule("tags"),
          actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
        },
      ],
      path,
    )
    const ingest = acquisitionIngest(store)
    ingest("starter", "a")
    ingest("other", "b")
    const db = new DatabaseSync(path)
    try {
      // 十张旧的坏回执夾在游标中，普通读取和下一次正常确认均须继续。
      for (let i = 0; i < 10; i++)
        db.prepare(
          "INSERT INTO content_tag_roundup_profiles(owner_id,identity_key,fingerprint,entity_labels,event_state,event_material_version) VALUES(?,?,?,?,?,?)",
        ).run("owner", `broken-${i}`, "fingerprint", "{", "pending", "version")
      store.contentRoundups.confirmMembers()
      const first = store.contentRoundups.publishedItems()[0]!
      expect(first).toBeTruthy()
      store.contentRoundups.readerState(first.id, { revision: first.revision, read: true })
      const late = ingest("late", "c", true),
        outside = ingest("outside", "d", true),
        invalid = ingest("bad-date", "c", true)
      db.prepare(
        "UPDATE content_tag_items SET payload=json_set(payload,'$.publishedAt','-271821-04-20T00:00:00.000Z') WHERE item_id='bad-date'",
      ).run()
      const lateStatus = () => store.contentTags.query([late])[0]!.roundupState
      expect(lateStatus()).toBe("pending")
      expect(store.contentRoundups.detail(first.id)?.sources).toHaveLength(2)
      vi.setSystemTime(now + 6_000)
      // 外层事务回滚时不能推进游标或发布记录；另一连接仍可完成本轮，旧卡不分叉。
      expect(() =>
        store.transaction(() => {
          store.contentRoundups.confirmMembers()
          throw new Error("rollback")
        }),
      ).toThrow("rollback")
      expect(lateStatus()).toBe("pending")
      const peer = new Store(path)
      stores.push(peer)
      peer.contentRoundups.confirmMembers()
      store.contentRoundups.confirmMembers()
      expect(lateStatus()).toBe("event")
      expect(store.contentTags.query([outside, invalid]).map((x) => x.roundupState)).toEqual([
        "pending",
        "pending",
      ])
      const later = store.contentRoundups.publishedItems()[0]!
      expect(later.id).toBe(first.id)
      expect(later.title).toBe(first.title)
      expect(
        store.contentRoundups
          .detail(first.id)!
          .sources.map((s) => s.id)
          .sort(),
      ).toEqual(["late", "other", "starter"])
      expect(store.contentRoundups.readerState(first.id)?.read).toBe(false)
      store.contentRoundups.confirmMembers()
      expect(store.contentRoundups.publishedItems()[0]!.revision).toBe(later.revision)
      expect(store.contentTags.claim()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it("待判扫描结束后，旧公告的核验恢复可由低频后台重检接回，不依赖主题序号", () => {
    vi.useFakeTimers()
    const now = Date.UTC(2026, 11, 7, 11)
    vi.setSystemTime(now)
    const dir = mkdtempSync(join(tmpdir(), "roundup-local-recheck-"))
    directories.push(dir)
    const path = join(dir, "read.sqlite")
    const { store } = setup(
      [
        rule("roundup"),
        {
          ...rule("tags"),
          actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
        },
      ],
      path,
    )
    const ingest = acquisitionIngest(store),
      pending = ingest("first-pending", "a", true)
    store.contentRoundups.confirmMembers()
    expect(store.contentTags.query([pending])[0]!.roundupState).toBe("pending")
    const later = ingest("verified-later", "b")
    const db = new DatabaseSync(path)
    try {
      db.prepare(
        "INSERT OR REPLACE INTO content_read_checks(owner_id,source_key,item_id,published_at,checked_at) VALUES(?,?,?,?,?)",
      ).run("owner", later.sourceKey, later.id, later.publishedAt, -1)
      vi.setSystemTime(now + 6 * 60_000)
      store.contentRoundups.confirmMembers()
      expect(store.contentTags.query([pending])[0]!.roundupState).toBe("pending")
      const sequence = () =>
        db.prepare("SELECT max(seq) AS n FROM content_roundup_topics WHERE owner_id='owner'").get()
          ?.n
      const before = sequence()
      db.prepare("UPDATE content_read_checks SET checked_at=1 WHERE item_id=?").run(later.id)
      expect(sequence()).toBe(before)
      vi.setSystemTime(now + 8 * 60_000)
      store.contentRoundups.confirmMembers()
      expect(store.contentTags.query([pending])[0]!.roundupState).toBe("pending")
      vi.setSystemTime(now + 37 * 60_000)
      store.contentRoundups.confirmMembers()
      expect(store.contentTags.query([pending])[0]!.roundupState).toBe("event")
      expect(store.contentRoundups.publishedItems()).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it.each(["证据完整", "归属待判"] as const)(
    "Aztec 开源 Oxide 的两家报道按原文依据归组：%s",
    (mode) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-07T05:20:00Z"))
      const { store } = setup([
        rule("roundup"),
        {
          ...rule("tags"),
          actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
        },
      ])
      const topic = "Aztec Labs开源Oxide安全协议"
      const rows = [
        {
          id: "1410466607225921539",
          sourceKey: "feed/a",
          title: "Aztec Labs 开源 Oxide,称 zk.money 已受保护",
          url: "https://www.techflowpost.com/newsletter/148643/aztec-labs-opensource-oxide-zk-money-protected",
          publishedAt: "2026-12-07T03:36:06.665Z",
          anchor:
            "Aztec Labs 表示，zk.money 桥上的资金此前已由其安全协议 Oxide 保护，并在当天开源 Oxide，供其他项目采用。",
          subject: "Aztec Labs",
          action: "开源 Oxide",
          fact: "zk.money 桥上的资金此前已由其安全协议 Oxide 保护",
        },
        {
          id: "1410524188208312341",
          sourceKey: "feed/b",
          title: "隐私网络 Aztec 开源 Oxide,应对 BN254 不安全警告",
          url: "https://www.chaincatcher.com/article/2310860",
          publishedAt: "2026-12-07T03:37:09.566Z",
          anchor: "Aztec 已推出并完全开源安全协议 Oxide。",
          subject: "Aztec",
          action: "完全开源安全协议 Oxide",
          fact: "zk.money 发帖称，平台资金安全，运行正常。",
        },
      ]
      for (const [index, row] of rows.entries()) {
        // 第一篇使用历史已保存的事件引文，第二篇的归属用两种人工回执回放，保留实际来源和条目 ID。
        const entry = {
          ...row,
          read: false,
          description: row.fact,
          content: index ? row.anchor + row.fact : row.anchor,
        }
        store.saveEntry(entry)
        store.contentTags.prefetchUnread([entry])
        const job = store.contentTags.claim()[0]!
        const candidate = index
          ? store.contentTags.roundupCandidates([job]).find((c) => c.topic === topic)
          : undefined
        if (index) expect(candidate?.id).toBeTruthy()
        store.contentTags.finish(
          job,
          [{ name: topic, id: null }],
          {
            topic,
            section: null,
            people: [],
            organizations: ["Aztec Labs"],
            needsEvidence: Boolean(index && mode === "归属待判"),
            event: {
              anchor: row.anchor,
              subject: row.subject,
              action: row.action,
              sameEvent: candidate?.id,
              recurring: false,
              occurrence: null,
            },
            reading: { kind: "development", quotes: [row.fact], headline: null },
          },
          candidate?.id
            ? { id: candidate.id, name: candidate.topic, basis: candidate.basis }
            : undefined,
        )
      }
      const [first, second] = store.contentTags.query(rows)
      expect(first?.roundupState).toBe("event")
      expect(second?.status).toBe("ready")
      expect(store.contentTags.claim()).toHaveLength(0)
      if (mode === "归属待判") {
        // 单有相同窄标签不会确认第二位成员；刷新和普通领取也不会重跑成功的打标任务。
        expect(second?.roundupState).toBe("pending")
        expect(store.contentRoundups.publishedItems()).toHaveLength(0)
      } else {
        expect(second?.roundupState).toBe("event")
        store.contentRoundups.confirmMembers()
        const cards = store.contentRoundups.publishedItems()
        expect(cards).toHaveLength(1)
        expect(cards[0]!.read).toBe(false)
        const sources = store.contentRoundups.detail(cards[0]!.id)!.sources
        expect(sources).toHaveLength(2)
        expect(sources).toEqual(
          expect.arrayContaining(
            rows.map(({ id, sourceKey, fact }) =>
              expect.objectContaining({ id, sourceKey, description: fact.normalize("NFKC") }),
            ),
          ),
        )
      }
    },
  )

  it("不同来源共用一张卡，低价值追加静默，实质更正只提醒一次，分析另列且可从历史卡打开", () => {
    vi.useFakeTimers()
    const start = Date.UTC(2026, 2, 1, 0)
    vi.setSystemTime(start)
    const { store, add } = setup()
    store.hiddenRead.activate("owner", () => new Set())
    const title = "青屿港班次调整",
      base = `${title}。相关部门公布了最新消息。`
    const append = (
      id: string,
      kind: "report" | "reaction" | "analysis" | "correction" | "development",
      fact: string,
      headline: string | null = null,
      publishedAt?: string,
    ) => {
      const origin = id === "reaction" || id === "104" ? "b" : "a"
      return add(
        id,
        origin,
        [title],
        {
          content: `<p>${base}</p><p>${fact}</p>`,
          title: id,
          ...(publishedAt ? { publishedAt } : {}),
          url:
            origin === "b"
              ? `https://x.com/harbor/status/${10240000 + id.length}`
              : `https://example.org/${id}`,
        },
        {
          topic: title,
          section: null,
          people: [],
          organizations: [],
          reading: { kind, quotes: [fact], headline },
        },
      )
    }
    const records: ArticleRecordWrite[] = []
    Object.assign(store.contentRoundups, {
      articleRecord: (_owner: string, record: ArticleRecordWrite) => records.push(record),
    })
    append("notice", "report", "港口从今天起调整渡轮班次")
    append("press", "report", "运营方已经公布新的轮渡时刻表")
    store.contentRoundups.confirmMembers()
    const initial = store.contentRoundups.publishedItems()[0]!
    expect(initial.read).toBe(false)
    expect(records).toMatchObject([
      { stage: "roundup", parsed: { cardId: initial.id }, action: "原文已确认入组" },
    ])
    expect(records[0]!.refs.map(({ id }) => id).sort()).toEqual(["notice", "press"])
    store.contentRoundups.confirmMembers()
    expect(records).toHaveLength(1)
    store.contentRoundups.readerState(initial.id, {
      read: true,
      collected: true,
      revision: initial.revision,
    })
    vi.setSystemTime(start + 60000)
    append("reaction", "reaction", "期待重新坐上这趟轮渡")
    const quiet = store.contentRoundups.publishedItems()[0]!
    expect(quiet).toMatchObject({
      id: initial.id,
      read: true,
      hasImportantUpdate: false,
      title,
      substantiveRevision: initial.substantiveRevision,
    })
    expect(quiet.revision).not.toBe(initial.revision)
    vi.setSystemTime(start + 120000)
    append("104", "analysis", "替代航线运能少了35%，早高峰会受影响")
    store.contentRoundups.confirmMembers()
    expect(
      records.some(
        (record) =>
          record.action === "独立原文已关联汇总卡" && record.refs.some((ref) => ref.id === "104"),
      ),
    ).toBe(true)
    const original = store.entry("feed/b", "104")!
    expect(store.contentTags.sharedReading(original)?.reading.kind).toBe("analysis")
    expect(
      store.contentTags.sharedReading({ ...original, content: "已经编辑过的另一份原文" }),
    ).toBeNull()
    expect(store.contentRoundups.coverage().some((item) => item.itemId === "104")).toBe(false)
    expect(store.hiddenRead.pending("owner", Date.now()).some((item) => item.id === "104")).toBe(
      false,
    )
    expect(
      store.contentRoundups.detail(initial.id)?.sources.find((s) => s.id === "104"),
    ).toMatchObject({ related: true, read: false })
    const correction = "晚班船更正为每日三班"
    vi.setSystemTime(start + 180000)
    // 原文发布在初次读卡之前，但更正现在才入库，时间线应以这次获证实的进展排序。
    const earlierPublication = new Date(start - 300000).toISOString()
    append("correction", "correction", correction, correction, earlierPublication)
    const updated = store.contentRoundups.publishedItems()[0]!
    expect(updated).toMatchObject({
      id: initial.id,
      read: false,
      hasImportantUpdate: true,
      collected: true,
      title: `${title} · ${correction}`,
      updatedAt: new Date(start + 180000).toISOString(),
    })
    expect(store.contentRoundups.detail(initial.id)?.updatedAt).toBe(updated.updatedAt)
    expect(
      store.contentRoundups.detail(initial.id)?.sources.find((s) => s.id === "correction")
        ?.publishedAt,
    ).toBe(earlierPublication)
    expect(
      store.contentRoundups
        .detail(initial.id)
        ?.sources.filter((s) => s.importantUpdate)
        .map((s) => s.id),
    ).toEqual(["correction"])
    expect(
      store.contentRoundups.readerState(initial.id, { revision: quiet.revision, read: true }),
    ).toBeNull()
    store.contentRoundups.readerState(initial.id, { revision: updated.revision, read: true })
    vi.setSystemTime(start + 240000)
    append("second-report", "development", correction)
    expect(store.contentRoundups.publishedItems()[0]).toMatchObject({
      id: initial.id,
      read: true,
      hasImportantUpdate: false,
    })
    expect(store.contentRoundups.detail(initial.id)?.updatedAt).toBe(updated.updatedAt)
    store.contentRoundups.confirmMembers()
    // 读者自己读了关联原文后，超过原始入组窗口仍能从此卡打开它。
    store.contentTags.originalReads.transaction(() =>
      store.contentTags.originalReads.apply(
        "owner",
        false,
        [{ id: "104", read: true }],
        1,
        Date.now(),
      ),
    )
    vi.setSystemTime(start + 4 * 86400000)
    expect(
      store.contentRoundups.detail(initial.id)?.sources.find((s) => s.id === "104"),
    ).toMatchObject({ related: true, read: true })
    store.contentRoundups.readerState(initial.id, { read: false })
    expect(store.contentRoundups.publishedItems()[0]).toMatchObject({
      read: false,
      hasImportantUpdate: false,
    })
  })

  it("升级前只读过旧修订时保留后加资料的未读状态和排序时间", () => {
    const sources = [3, 2, 1].map((i) => ({
      id: String(i),
      sourceKey: "feed/a",
      title: `旧报道 ${i}`,
      description: `既有简介 ${i}`,
      publishedAt: new Date(Date.UTC(2026, 4, i)).toISOString(),
      url: null,
      sourceTitle: "来源",
    }))
    const title = "港口停航",
      earlier = legacyRevision(title, sources.slice(1))
    const card: ContentRoundup = {
      id: "port",
      title,
      sources,
      revision: legacyRevision(title, sources),
      updatedAt: sources[0]!.publishedAt,
    }
    const keepers = new Map<string, string>()
    const oldReceipt = { read_revision: earlier }
    expect(readingView(card, keepers, oldReceipt)).toMatchObject({
      read: false,
      updatedAt: card.updatedAt,
      substantiveRevision: card.revision,
    })
    const seen = [
      ...readingView({ ...card, sources: sources.slice(1), revision: earlier }, keepers, oldReceipt)
        .snapshot,
    ]
    expect(
      readingView(card, keepers, { ...oldReceipt, read_signals: JSON.stringify(seen) }).read,
    ).toBe(false)
    expect(readingView(card, keepers, { read_revision: card.revision }).read).toBe(true)
  })

  it("贡献引文无法定位时保持待判，原文继续独立可读", () => {
    const { store, add } = setup()
    const topic = "轨道飞行试验"
    add("base", "a", [topic])
    add(
      "bad",
      "b",
      [topic],
      {},
      {
        topic,
        section: null,
        people: [],
        organizations: [],
        reading: { kind: "development", quotes: ["本原文没有这句被改写的数字"], headline: null },
      },
    )
    expect(store.contentRoundups.confirmMembers()).toEqual([])
    expect(store.entry("feed/b", "bad")?.read).toBe(false)
  })

  it("已读旧起点只能通过当前同规则已确认且仍可用的成员续接", () => {
    vi.useFakeTimers()
    const start = Date.parse("2026-01-01T08:00:00Z")
    vi.setSystemTime(start)
    const { store, add, publish } = setup()
    const root = add("root", "a", undefined, { read: true })
    const db = (store as unknown as { db: DatabaseSync }).db
    const row = db
      .prepare(
        `SELECT p.topic_id,p.identity_key,p.fingerprint,p.event_material_version
      FROM content_tag_roundup_profiles p JOIN content_tag_items i USING(owner_id,identity_key,fingerprint)
      WHERE i.item_id=?`,
      )
      .get(root.id)!
    const basis = {
      identity: String(row.identity_key),
      fingerprint: String(row.fingerprint),
      version: String(row.event_material_version),
      sourceKey: root.sourceKey,
      itemId: root.id,
    }
    const canUse = () =>
      store.contentRoundups.hasRecentConfirmedPeer("owner", String(row.topic_id), basis, root)
    vi.setSystemTime(start + 30 * 3_600_000)
    add("peer", "b", undefined, { read: true })
    expect(canUse()).toBe(false)
    store.contentRoundups.confirmMembers()
    vi.setSystemTime(start + 60 * 3_600_000)
    expect(canUse()).toBe(true)
    expect(
      store.contentRoundups.hasRecentConfirmedPeer(
        "owner",
        String(row.topic_id),
        { ...basis, fingerprint: "changed" },
        root,
      ),
    ).toBe(false)
    publish([rule("roundup", scope("c"), scope("d"))])
    expect(canUse()).toBe(false)
    publish([rule("roundup")])
    vi.setSystemTime(start + 81 * 3_600_000)
    expect(canUse()).toBe(false)
  })

  it("本卡折叠已核实的同文来源，新增数字独立展示，代表离开卡片或人工恢复时重新展开", () => {
    const dedupe: AutomationRule = {
      ...rule("dedupe"),
      actions: [{ type: "ai_dedupe", engine: "content", scope: all }],
    }
    const { store, add, publish } = setup([rule("roundup"), dedupe])
    const topic = "青屿轮渡暂停夜航"
    const body = "<p>青屿轮渡暂停夜航。相关部门公布了最新消息。</p>"
    add("101", "a", [topic], { title: "轮渡公司停航公告", content: body })
    add("102", "b", [topic], { title: "另一来源转发停航公告", content: body })
    store.hiddenRead.activate("owner", () => new Set())
    store.contentDedupe.plan()
    const [pair] = store.contentDedupe.claim()
    expect(pair).toBeDefined()
    for (const item of pair!.items)
      store.contentDedupe.saveMaterial(item, store.entry(item.entry.sourceKey, item.entry.id)!)
    store.contentDedupe.finish(pair!, {
      pairKey: pair!.key,
      duplicate: true,
      confidence: 1,
      status: "decided",
      verdict: "equivalent",
      keepEntryId: "101",
      hideEntryId: "102",
      reason: "两篇均为同一份完整停航公告",
    })
    add("103", "c", [topic], { title: "港务部门称本次停航涉及三班船" })
    const [card] = store.contentRoundups.publishedItems()
    const detail = () => store.contentRoundups.detail(card!.id)!
    expect(detail().sources.find((item) => item.id === "102")).toMatchObject({
      title: "另一来源转发停航公告",
      sourceTitle: "来源 b",
      url: "https://example.org/102",
      read: false,
      duplicateOf: "101",
    })
    expect(detail().sources.find((item) => item.id === "103")).not.toHaveProperty("duplicateOf")
    expect(card!.summary).not.toContain("另一来源转发")
    expect(card!.summary).toContain("涉及三班船")
    // 判重和浏览列表不产生读态请求；首次入组为代表、转述及新增事实分别登记。
    const pending = () => store.hiddenRead.pending("owner", Date.now())
    expect(pending()).toEqual([])
    store.contentRoundups.confirmMembers()
    const receipts = pending()
    expect(receipts.map(({ id }) => id).sort()).toEqual(["101", "102", "103"])
    expect(receipts.every(({ reason }) => reason === "roundup")).toBe(true)
    expect(store.contentRoundups.readerState(card!.id)?.read).toBe(false)
    store.contentRoundups.readerState(card!.id, { revision: card!.revision, read: true })
    expect(pending()).toEqual(receipts)
    expect(store.entry("feed/b", "102")?.read).toBe(false)
    // 同一规则内缩小来源范围，隐藏方仍然是全局重复，但代表已不在此卡。
    publish([rule("roundup", scope("feed/b"), scope("feed/c")), dedupe])
    expect(detail().sources.find((item) => item.id === "102")).not.toHaveProperty("duplicateOf")
    expect(store.contentRoundups.publishedItems()[0]!.summary).toContain("另一来源转发")
    publish([rule("roundup"), dedupe])
    const keeper = store.contentDedupe.roles().find((role) => role.kind === "keeper")!
    const merged = store.contentDedupe.roles().find((role) => role.kind === "merged")!
    store.contentDedupe.restore(
      merged.inputSeq,
      store.contentDedupe.group(keeper.inputSeq, { offset: 0, limit: 10 }).fingerprint,
    )
    expect(detail().sources.find((item) => item.id === "102")).not.toHaveProperty("duplicateOf")
    expect(store.contentRoundups.readerState(card!.id)?.read).toBe(true)
  })

  it("同一成员修订正文只更新凭据，后来加入的文章单独排队标读", () => {
    const { store, add } = setup()
    add("101", "a")
    add("102", "b")
    // 模拟旧版本留下的成员，启动后既不扫旧文，也不把正文修订当成重新入组。
    expect(store.contentRoundups.confirmMembers()).toHaveLength(2)
    store.hiddenRead.activate("owner", () => new Set())
    add("101", "a", undefined, { title: "同一报道的修订标题" })
    expect(store.contentRoundups.confirmMembers()).toHaveLength(2)
    expect(store.hiddenRead.pending("owner", Date.now())).toEqual([])
    add("103", "c")
    expect(store.contentRoundups.confirmMembers()).toHaveLength(3)
    expect(store.hiddenRead.pending("owner", Date.now())).toMatchObject([
      { id: "103", reason: "roundup" },
    ])
  })

  it("有独立正文凭据但同名的两次停航按已核实的事件身份分卡", () => {
    const { store, add } = setup()
    const topic = "青屿轮渡停航"
    for (const [id, identity] of [
      ["a", "第一班"],
      ["b", "第一班"],
      ["c", "第二班"],
      ["d", "第二班"],
    ] as const)
      add(
        id,
        "a",
        [topic],
        { title: `${identity}报道`, content: `${topic}。相关部门公布了最新消息。${identity}。` },
        undefined,
        identity,
      )
    const cards = store.contentRoundups.publishedItems()
    expect(cards.map((card) => card.title)).toEqual([topic, topic])
    expect(
      cards
        .map((card) =>
          store.contentRoundups
            .detail(card.id)!
            .sources.map((s) => s.id)
            .sort(),
        )
        .sort(),
    ).toEqual([
      ["a", "b"],
      ["c", "d"],
    ])
  })

  it("旧细标签和宽主题不新成卡，已确认的老卡成员不能跨材料、跨规则借用", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-legacy-proof-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const { add, store, publish } = setup([rule("existing"), rule("other")], path)
    add("a", "a", ["AI"], { title: "模型训练计划发布" }, null)
    add("b", "b", ["AI"], { title: "另一家宣布芯片降价" }, null)
    add("c", "c", ["AI"], { title: "图像工具故障" }, null)
    expect(store.contentRoundups.publishedItems()).toEqual([])
    const db = new DatabaseSync(path)
    try {
      // 模拟上版已发布的两份凭据和一份已被新正文替代的凭据，无需重跑历史标签。
      db.exec(`INSERT INTO content_roundup_confirmed
        SELECT m.owner_id,m.label_id,'existing',m.source_key,m.item_id,
          CASE WHEN m.item_id='c' THEN 'old-fingerprint' ELSE t.fingerprint END,0
        FROM content_tag_members m JOIN content_tag_items t USING(owner_id,source_key,item_id)`)
      const [card] = store.contentRoundups.publishedItems()
      expect(card?.materialCount).toBe(2)
      expect(store.contentRoundups.preview("feed/c", "c", [rule("existing")])).toEqual([])
      expect(store.contentRoundups.preview("feed/a", "a", [rule("other")])).toEqual([])
      store.contentRoundups.confirmMembers()
      publish([rule("other")])
      expect(store.contentRoundups.publishedItems()).toEqual([])
    } finally {
      db.close()
    }
  })

  it("主事件容纳求证、传播和经营影响，同一机构的独立议题与多事件简报不重复成卡", () => {
    const { store, add } = setup()
    const event = "青屿轮渡停航"
    const fares = "青屿轮渡票价改革"
    const group = (topic: string | null, section: string | null) => ({
      topic,
      section,
      people: [],
      organizations: ["青屿轮渡"],
    })
    const narrow = ["轮渡相关报道"]
    // 不同细标签的来源可凭同一具体事件入组；每条新原文只占一个位置。
    add("legacy", "a", [event])
    add("notice", "a", narrow, {}, group(event, "消息与核实"))
    const market = add("market", "b", ["停航后的收入预期"], {}, group(event, "经营影响"))
    add("social", "c", narrow, {}, group(event, "公众反应"))
    add("fare", "a", narrow, {}, group(fares, "听证进展"))
    add("analysis", "d", ["票价成本研究"], {}, group(fares, "成本测算"))
    add("digest", "c", [event], {}, group(null, null))
    const cards = store.contentRoundups.publishedItems()
    expect(cards.map((card) => [card.title, card.materialCount]).sort()).toEqual(
      [
        [event, 4],
        [fares, 2],
      ].sort(),
    )
    const card = cards.find((item) => item.title === event)!
    const sources = store.contentRoundups.detail(card.id)!.sources
    expect(sources.find((source) => source.id === market.id)).toMatchObject({
      section: "经营影响",
      labels: [
        expect.objectContaining({ name: "停航后的收入预期" }),
        expect.objectContaining({ name: "青屿轮渡" }),
      ],
    })
    expect(sources.find((source) => source.id === "legacy")).not.toHaveProperty("section")
    const preview = store.contentRoundups.preview(market.sourceKey, market.id, [rule("roundup")])
    expect(preview.map((entry) => entry.id)).toEqual([card.id])
    expect(store.contentRoundups.preview("feed/c", "digest", [rule("roundup")])).toEqual([])
    expect(store.contentRoundups.confirmMembers()).toHaveLength(6)
    expect(store.contentRoundups.coverage().some((item) => item.itemId === "digest")).toBe(false)
  })

  it("已确认成员的正文版本变化后，另一个进程立即撤回旧卡和试运行归属", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-material-version-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const { store, add } = setup(undefined, path)
    const one = add("a", "a")
    add("b", "b")
    const reader = new Store(path)
    stores.push(reader)
    const [card] = reader.contentRoundups.publishedItems()
    store.contentRoundups.confirmMembers()
    const db = new DatabaseSync(path)
    try {
      // 模拟正文尾部更正，其他来源尚未复核；细标签指纹与已发布凭据均仍保持原值。
      db.prepare(
        `UPDATE content_tag_items SET payload=json_set(payload,'$.roundupMaterial.version',?)
        WHERE owner_id='owner' AND source_key=? AND item_id=?`,
      ).run("corrected-material", one.sourceKey, one.id)
      expect(reader.contentRoundups.detail(card!.id)).toBeNull()
      expect(reader.contentRoundups.coverage()).toEqual([])
      expect(reader.contentRoundups.preview(one.sourceKey, one.id, [rule("roundup")])).toEqual([])
    } finally {
      db.close()
    }
  })

  it("观点角度随原文换题而失效，跨连接可读到最新归属与同一份实体标签", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-classification-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const { store, add } = setup(undefined, path)
    const primary = "沿海城市建筑节能方法"
    const analysis = {
      topic: primary,
      section: "研究报告",
      people: [],
      organizations: ["建筑学会"],
    }
    add("one", "a", ["自然通风"], {}, analysis)
    const item = add("two", "b", ["遮阳设计"], {}, { ...analysis, section: "工程实践" })
    const other = new Store(path)
    stores.push(other)
    const [card] = other.contentRoundups.publishedItems()
    expect(card!.materialCount).toBe(2)
    // 已有原文更新为同机构的另一事件，旧版本的主题或人物不可泄漏到新版本。
    const updated = { ...item, title: "建筑学会发布独立年报" }
    store.contentTags.enqueue([updated])
    const [job] = store.contentTags.claim()
    store.contentTags.finish(job!, [{ id: null, name: "协会年报" }], {
      topic: "建筑学会发布年报",
      section: "报告发布",
      people: [],
      organizations: ["建筑学会"],
    })
    expect(other.contentRoundups.detail(card!.id)).toBeNull()
    expect(other.contentRoundups.coverage()).toEqual([])
  })

  it("人工校正已发布的汇总别名时，一并迁移新式归属，保留小标题与原文细标签", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-topic-correction-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const { store, add } = setup(undefined, path)
    const primary = "青禾品牌公布换季计划"
    const alias = "青禾换季方案发布"
    for (const [id, topic, section] of [
      ["one", primary, "公告"],
      ["two", primary, "经销商回应"],
      ["three", alias, "顾客反馈"],
      ["four", alias, "门店变化"],
    ] as const)
      add(id, "a", ["青禾"], {}, { topic, section, people: [], organizations: ["青禾"] })
    const old = store.contentRoundups.publishedItems().find((card) => card.title === alias)!
    const db = new DatabaseSync(path)
    try {
      const id = (name: string) =>
        String(
          db
            .prepare(
              "SELECT id FROM content_tag_labels WHERE owner_id='owner' AND name=? AND name_key LIKE 'roundup-event:%'",
            )
            .get(name)!.id,
        )
      expect(store.contentRoundups.mergeTopics(id(primary), [id(alias)])).toEqual({
        aliases: 1,
        entries: 2,
      })
      expect(store.contentRoundups.publishedItems()).toMatchObject([
        { title: primary, materialCount: 4 },
      ])
      const detail = store.contentRoundups.detail(old.id)!
      const source = detail.sources.find((entry) => entry.id === "three")!
      expect(source.section).toBe("顾客反馈")
      // 同名实体与原文已有标签只显示一份。
      expect(source.labels.map((label) => label.name)).toEqual(["青禾"])
    } finally {
      db.close()
    }
  })

  it.each([false, true])(
    "合并三个历史同义标签，旧链接、原文和收藏继续有效（全部读过 %s）",
    (allRead) => {
      const dir = mkdtempSync(join(tmpdir(), "roundup-alias-"))
      directories.push(dir)
      const path = join(dir, "store.sqlite")
      const { store, add } = setup(
        [
          rule("roundup"),
          {
            ...rule("tags"),
            actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
          },
        ],
        path,
      )
      const db = new DatabaseSync(path)
      try {
        // 升级前已经独立发布的三个 ID；其中一个来源同时有独立的细标签。
        const names = ["沃伦·巴菲特逝世", "沃伦·巴菲特去世", "巴菲特逝世"]
        const tags = names.map((name, index) => ({ id: `ct_${index}`, name }))
        for (const tag of tags)
          db.prepare("INSERT INTO content_tag_labels VALUES('owner',?,?,?)").run(
            tag.id,
            tag.name,
            tag.name.replace("·", ""),
          )
        const entries = names.flatMap((name, i) => [
          add(String(100 + i * 2), "a", [name], {}, null),
          add(String(101 + i * 2), "b", i === 1 ? [name, "投资理念"] : [name], {}, null),
        ])
        // 旧版本按标签创建的三个历史卡，必须带有各自精确的成员凭据。
        db.exec(`INSERT INTO content_roundup_confirmed
          SELECT m.owner_id,m.label_id,'roundup',m.source_key,m.item_id,t.fingerprint,0
          FROM content_tag_members m JOIN content_tag_items t USING(owner_id,source_key,item_id)
          WHERE m.label_id IN ('ct_0','ct_1','ct_2')`)
        const lecture = "巴菲特1998年佛罗里达大学演讲"
        add("lecture1", "c", [lecture])
        add("lecture2", "d", [lecture])
        store.contentRoundups.confirmMembers()
        const otherReader = new Store(path)
        stores.push(otherReader)
        const cards = otherReader.contentRoundups
          .publishedItems()
          .filter((card) => names.includes(card.title))
        expect(cards).toHaveLength(3)
        for (const card of cards)
          store.contentRoundups.readerState(card.id, {
            read: allRead || card.title !== names[2],
            collected: card.title === names[1],
          })
        const reads = store.contentTags.originalReads
        reads.transaction(() =>
          reads.apply(
            "owner",
            false,
            entries.map(({ id }) => ({ id, read: true })),
            1,
            Date.now(),
          ),
        )
        expect(entries.every((entry) => store.entry(entry.sourceKey, entry.id)?.read)).toBe(true)
        const outbox = () => db.prepare("SELECT * FROM hidden_read_outbox ORDER BY item_id").all()
        const before = outbox()
        expect(store.contentRoundups.mergeTopics("ct_0", ["ct_1", "ct_2"])).toEqual({
          aliases: 2,
          entries: 4,
        })
        expect(store.contentRoundups.mergeTopics("ct_0", ["ct_1", "ct_2"])).toEqual({
          aliases: 0,
          entries: 0,
        })
        const list = otherReader.contentRoundups.publishedItems()
        expect(list).toHaveLength(2)
        const merged = list.find((card) => card.title === names[0])!
        expect(merged).toMatchObject({ materialCount: 6, collected: true, read: allRead })
        expect(list.find((card) => card.title === lecture)?.materialCount).toBe(2)
        for (const card of cards) {
          expect(otherReader.contentRoundups.detail(card.id)).toMatchObject({
            id: card.id,
            revision: merged.revision,
            title: names[0],
          })
          expect(
            otherReader.contentRoundups.readerState(card.id, {
              read: true,
              revision: card.revision,
            }),
          ).toBeNull()
        }
        expect(store.contentTags.query(entries)[3]!.labels.map((tag) => tag.name)).toEqual([
          names[0],
          "投资理念",
        ])
        expect(entries.every((entry) => store.entry(entry.sourceKey, entry.id)?.read)).toBe(true)
        store.contentRoundups.confirmMembers()
        expect(outbox()).toEqual(before)
        const oldId = cards.find((card) => card.title === names[1])!.id
        expect(
          otherReader.contentRoundups.readerState(oldId, {
            collected: false,
            revision: merged.revision,
          })?.collected,
        ).toBe(false)
        expect(store.contentRoundups.readerState(merged.id)?.collected).toBe(false)
        // 新的事件同义措辞沿用规范主题，同姓的另一人和核实消息的文章分别保留自己的标签。
        const next = add("next", "a", ["巴菲特辞世"])
        const relative = add("relative", "a", ["霍华德·巴菲特逝世"])
        const verification = add("verify", "b", ["巴菲特离世消息核实"])
        expect(
          store.contentTags
            .query([next, relative, verification])
            .map((item) => item.labels[0]!.name),
        ).toEqual([names[0], "霍华德·巴菲特逝世", "巴菲特离世消息核实"])
        // 同义细标签不自动授予新文章加入历史卡的资格。
        expect(otherReader.contentRoundups.detail(oldId)?.sources).toHaveLength(6)
      } finally {
        db.close()
      }
    },
  )

  it("两个标签已有共同原文时只保留一次，迟到的旧标签 ID 也复用规范标签", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-shared-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const { store, add } = setup(
      [
        rule("roundup"),
        {
          ...rule("tags"),
          actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
        },
      ],
      path,
    )
    const first = "青鸟公司发布一号芯片"
    const alias = "青鸟公司推出一号芯片"
    add("shared", "a", [alias, first], {}, null)
    add("original", "b", [first], {}, null)
    add("updated", "c", [alias], {}, null)
    const history = new DatabaseSync(path)
    try {
      // 老版共享一篇原文的两个旧卡均已有成员凭据，升级后仍可合并。
      history.exec(`INSERT INTO content_roundup_confirmed
        SELECT m.owner_id,m.label_id,'roundup',m.source_key,m.item_id,t.fingerprint,0
        FROM content_tag_members m JOIN content_tag_items t USING(owner_id,source_key,item_id)
        WHERE m.item_id IN ('shared','original','updated')`)
    } finally {
      history.close()
    }
    const cards = store.contentRoundups.publishedItems()
    const group = store.contentRoundups.detail(cards.find((card) => card.title === alias)!.id)!
    const tags = group.sources.find((source) => source.id === "shared")!.labels
    const target = tags.find((tag) => tag.name === first)!
    const old = tags.find((tag) => tag.name === alias)!
    store.contentRoundups.confirmMembers()
    expect(() => store.contentRoundups.mergeTopics(target.id, [old.id, "unknown"])).toThrow(
      "invalid_tag_alias",
    )
    expect(store.contentRoundups.publishedItems()).toHaveLength(2)
    store.contentRoundups.mergeTopics(target.id, [old.id])
    const merged = store.contentRoundups.detail(group.id)!
    expect(merged.sources).toHaveLength(3)
    expect(merged.sources.find((source) => source.id === "shared")!.labels).toEqual([target])
    // 在途任务的细标签改用规范标签；只有旧标签引用不能加入历史卡。
    const laterOriginal = {
      id: "later",
      sourceKey: "feed/a",
      title: "芯片后续报道",
      description: "",
      content: alias,
      read: false,
      publishedAt: new Date(Date.now() - 1000).toISOString(),
      url: null,
    }
    store.saveEntry(laterOriginal)
    store.contentTags.enqueue([laterOriginal])
    const later = store.contentTags.claim()[0]!
    store.contentTags.finish(later, [old], {
      topic: alias,
      section: null,
      people: [],
      organizations: [],
      event: {
        subject: "青鸟公司",
        action: "推出一号芯片",
        anchor: alias,
        recurring: false,
        occurrence: null,
      },
    })
    expect(store.contentTags.query([laterOriginal])[0]!.labels).toEqual([target])
    expect(store.contentRoundups.detail(group.id)!.sources).toHaveLength(3)
  })

  it("独立汇总规则准备标签，候选范围不反向触发；精确身份去重且详情不读取正文", () => {
    const { store, add } = setup([rule("scope", scope("feed/a"), scope("feed/b", "feed/c"))])
    const first = add("one", "a", ["轨道飞行试验"])
    add("alias", "b", ["轨道飞行试验"], { url: `${first.url}?utm_source=rss` })
    expect(store.contentRoundups.publishedItems()).toEqual([])
    add("two", "b", ["轨道飞行试验"])
    add("three", "c", ["轨道飞行试验"])
    add("outside", "d", ["轨道飞行试验"])
    const [card] = store.contentRoundups.publishedItems()
    expect(store.contentRoundups.publishedItems()).toHaveLength(1)
    expect(card).toMatchObject({ title: "轨道飞行试验", materialCount: 3, read: false })
    const detail = store.contentRoundups.detail(card!.id)!
    expect(detail.sources).toContainEqual(
      expect.objectContaining({
        id: "two",
        description: "简介 two",
        sourceTitle: "来源 b",
        sourceKey: "feed/b",
      }),
    )
    expect(detail.sources.some((entry) => "content" in entry || entry.id === "outside")).toBe(false)
    expect(detail.sources.find((entry) => entry.id === "alias")).toMatchObject({
      duplicateOf: "one",
      sourceTitle: "来源 b",
      url: `${first.url}?utm_source=rss`,
    })
    expect(store.contentRoundups.coverage()).toHaveLength(4)
    expect(store.contentAutomation.allows("stories", first)).toBe(false)
    const other = { ...detail.sources.find((item) => item.id === "two")!, read: false }
    expect(store.contentAutomation.canHide("roundups", other, [first, other])).toBe(true)
  })

  it("重复读取不推进修订；标读和收藏仅影响卡片，旧回执和撤权成员无法读取", () => {
    const { store, add, publish } = setup()
    add("one", "a")
    add("two", "b")
    const [card] = store.contentRoundups.publishedItems()
    const version = store.contentRoundups.version()
    expect(store.contentRoundups.version()).toBe(version)
    expect(
      store.contentRoundups.readerState(card!.id, {
        read: true,
        collected: true,
        revision: card!.revision,
      }),
    ).toMatchObject({ read: true, collected: true })
    expect(store.entry("feed/b", "two")?.read).toBe(false)
    // 第三份普通报道只增加可读来源，不重复提醒已读卡。
    add("three", "c")
    const newCard = store.contentRoundups.publishedItems()[0]!
    expect(newCard).toMatchObject({
      id: card!.id,
      read: true,
      collected: true,
      hasImportantUpdate: false,
      materialCount: 3,
    })
    expect(
      store.contentRoundups.readerState(card!.id, { read: true, revision: card!.revision }),
    ).toBeNull()
    expect(store.contentRoundups.detail(card!.id, card!.revision)).toBeNull()
    publish([rule("roundup", scope("feed/b"), scope("feed/c"))])
    expect(store.contentRoundups.detail(card!.id, newCard.revision)).toBeNull()
    expect(store.contentRoundups.publishedItems().map((item) => item.materialCount)).toEqual([2])
    publish([{ ...rule("roundup"), enabled: false }])
    expect(store.contentRoundups.publishedItems()).toEqual([])
  })

  it("没有简介时详情可用原文开头，保留已有简介、卡片修订和未读状态", () => {
    const { store, add } = setup()
    const opening = "轨道飞行试验。相关部门公布了最新消息。"
    add("short", "a", undefined, { description: null, content: `<p>${opening}正文资料。</p>` })
    add("supplied", "b", undefined, { description: "<p>来源自己的简介</p>" })
    add("long", "c", undefined, {
      description: "",
      content: `<p>${opening}${"🌏".repeat(1000)}</p>`,
    })
    const card = store.contentRoundups.publishedItems()[0]!
    const descriptions = new Map(
      store.contentRoundups.detail(card.id)?.sources.map((s) => [s.id, s.description]),
    )
    expect(descriptions.get("short")).toBe(`${opening}正文资料。`)
    expect(descriptions.get("supplied")).toBe("来源自己的简介")
    expect(descriptions.get("long")).toMatch(/^轨道飞行试验。相关部门公布了最新消息。🌏+$/u)
    expect(Array.from(descriptions.get("long")!)).toHaveLength(150)
    expect(store.contentRoundups.publishedItems()[0]).toMatchObject({
      revision: card.revision,
      read: false,
    })
  })

  it("同事件的多个触发只共享一次候选，独立规则范围不拼接", () => {
    const { store, add, publish } = setup([
      rule("ab", scope("feed/a"), scope("feed/b")),
      rule("cd", scope("feed/c"), scope("feed/d")),
    ])
    const a = add("a1", "a", ["国投公布配股方案"], {
      description: "文".repeat(500),
      publishedAt: "2026-01-01T09:30:00+08:00",
    })
    add("a2", "a", ["国投公布配股方案"], { publishedAt: "2026-01-01T01:00:00Z" })
    add("c", "c", ["国投公布配股方案"])
    expect(store.contentRoundups.publishedItems()).toEqual([])
    add("b", "b", ["国投公布配股方案"], { publishedAt: "2026-01-01T02:00:00Z" })
    add("d", "d", ["国投公布配股方案"])
    const cards = store.contentRoundups.publishedItems()
    expect(cards.map((item) => item.materialCount).sort()).toEqual([2, 3])
    const card = cards.find((item) => item.materialCount === 3)!
    expect(store.contentRoundups.detail(card.id)?.sources.map((member) => member.id)).toEqual([
      "b",
      "a1",
      "a2",
    ])
    expect(store.contentRoundups.detail(card.id)?.sources[1]?.description).toHaveLength(300)
    const mixed = rule("ab", scope("feed/a"), scope("feed/b"))
    mixed.actions.unshift({ type: "local_filter", mode: "dim" })
    publish([mixed])
    expect(store.contentRoundups.publishedItems()[0]?.id).toBe(card.id)
    const signedOut = vi.spyOn(store, "ownerId", "get").mockReturnValue(null)
    expect(store.contentRoundups.detail(card.id)).toBeNull()
    expect(store.contentRoundups.publishedItems()).toEqual([])
    signedOut.mockRestore()
    expect(store.entry(a.sourceKey, a.id)?.read).toBe(false)
  })

  it("两条规则形成同一张卡片时，撤销其中一条仍能阅读已经标读的旧文", () => {
    const { store, add, publish } = setup([rule("first"), rule("second")])
    const publishedAt = new Date(Date.now() - 4 * 86_400_000).toISOString()
    const first = add("1", "a", undefined, { publishedAt })
    const second = add("2", "b", undefined, { publishedAt })
    // 旧的浏览器列表可能早已过期，先用官方读态确认两篇仍未读，才可首次入组。
    const reads = store.contentTags.originalReads
    expect(store.contentRoundups.publishedItems()).toEqual([])
    reads.transaction(() =>
      reads.apply(
        "owner",
        false,
        [
          { id: first.id, read: false },
          { id: second.id, read: false },
        ],
        1,
        Date.now(),
      ),
    )
    store.contentRoundups.confirmMembers()
    expect(store.contentRoundups.publishedItems()).toHaveLength(1)
    reads.transaction(() =>
      reads.apply(
        "owner",
        false,
        [
          { id: first.id, read: true },
          { id: second.id, read: true },
        ],
        2,
        Date.now(),
      ),
    )
    publish([rule("second")])
    expect(store.entry(first.sourceKey, first.id)?.read).toBe(true)
    expect(store.contentRoundups.publishedItems()).toMatchObject([{ materialCount: 2 }])
  })

  it("隐藏前确认成员，跨连接和重启保留已自动标读的旧文；普通旧已读不借用资格", () => {
    const dir = mkdtempSync(join(tmpdir(), "roundup-member-"))
    directories.push(dir)
    const path = join(dir, "store.sqlite")
    const unread: ConditionSet = {
      anyOf: [{ allOf: [{ field: "status", operator: "eq", value: "unread" }] }],
    }
    const { store, add, publish } = setup([rule("live", unread, unread)], path)
    const publishedAt = "2020-01-01T00:00:00Z"
    const old = add("unrelated", "d", undefined, { publishedAt })
    store.contentTags.enqueue([{ ...old, read: true }])
    const a = add("a", "a", undefined, { publishedAt })
    const b = add("b", "b", undefined, { publishedAt })
    const c = add("c", "c", undefined, { publishedAt })
    const reader = new Store(path)
    stores.push(reader)
    const card = reader.contentRoundups.publishedItems()[0]!
    const db = new DatabaseSync(path)
    try {
      const savedCount = () =>
        Number(db.prepare("SELECT count(*) AS n FROM content_roundup_confirmed").get()?.n)
      // 打开或刷新列表只读；确认前没有持久成员，更不产生远端已读回写。
      expect(savedCount()).toBe(0)
      expect(store.contentRoundups.confirmMembers()).toHaveLength(3)
      expect(savedCount()).toBe(3)
      const generation = reader.contentRoundups.version()
      expect(store.contentRoundups.confirmMembers()).toHaveLength(3)
      expect(reader.contentRoundups.version()).toBe(generation)
      for (const entry of [a, b, c]) store.contentTags.enqueue([{ ...entry, read: true }])
      const restarted = new Store(path)
      stores.push(restarted)
      for (const client of [reader, restarted])
        expect(
          client.contentRoundups
            .detail(card.id, card.revision)
            ?.sources.map((member) => member.id)
            .sort(),
        ).toEqual(["a", "b", "c"])
      publish([rule("live", scope("feed/a"), scope("feed/b"))])
      expect(
        reader.contentRoundups
          .detail(card.id)
          ?.sources.map((member) => member.id)
          .sort(),
      ).toEqual(["a", "b"])
      expect(store.contentRoundups.confirmMembers()).toHaveLength(2)
      expect(savedCount()).toBe(2)
      const schedule = store.schedule.snapshot()
      store.schedule.save({ ...schedule.config!, enabled: false }, schedule.revision)
      expect(reader.contentRoundups.coverage()).toEqual([])
      expect(reader.contentRoundups.detail(card.id)?.sources).toHaveLength(2)
      store.schedule.save(
        { ...schedule.config!, enabled: true },
        store.schedule.snapshot().revision,
      )
      // 原文重新分类为另一事件后即失去旧卡资格。
      const moved = { ...b, title: "另一件事", content: "青屿轮渡延长夜航时间", read: false }
      store.saveEntry(moved)
      store.contentTags.enqueue([moved])
      store.contentTags.finish(
        store.contentTags.claim()[0]!,
        [{ id: null, name: "轮渡延长夜航" }],
        {
          topic: "轮渡延长夜航",
          section: null,
          people: [],
          organizations: [],
          event: {
            subject: "青屿轮渡",
            action: "延长夜航",
            anchor: moved.content,
            recurring: false,
            occurrence: null,
          },
        },
      )
      expect(reader.contentRoundups.detail(card.id)).toBeNull()
      expect(store.contentRoundups.confirmMembers()).toEqual([])
      expect(savedCount()).toBe(0)
      publish([rule("different", scope("feed/a"), scope("feed/b"))])
      expect(store.contentRoundups.confirmMembers()).toEqual([])
      expect(savedCount()).toBe(0)
    } finally {
      db.close()
    }
  })

  it("纯汇总独立预取从未在列表出现的触发和候选订阅，其他订阅不发请求", async () => {
    const { store } = setup([rule("pair", scope("feed/a"), scope("feed/b"))])
    const unreadPage = vi.fn(async (sources: readonly Source[]) =>
      sources.map((source) => ({
        id: source.id,
        sourceKey: source.key,
        title: source.title,
        description: "候选简介",
        content: null,
        url: null,
        read: false,
        publishedAt: "2020-01-01T00:00:00Z",
      })),
    )
    const prefetch = new ContentUnreadPrefetch(store, async () => ({
      session: async () => ({ ownerId: "owner", expiresAt: null }),
      unreadPage,
    }))
    expect(await prefetch.run(new AbortController().signal)).toMatchObject({ queued: 2 })
    expect(
      unreadPage.mock.calls.flatMap(([sources]) => sources.map((source) => source.key)).sort(),
    ).toEqual(["feed/a", "feed/b"])
    expect(
      store.contentTags
        .claim()
        .map((job) => job.entry.id)
        .sort(),
    ).toEqual(["a", "b"])
  })

  it("已读48小时到界后使列表失效，历史未读有效；独立草稿试运行只用标题简介", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { store, add } = setup()
    add("old", "a", undefined, { publishedAt: "2020-01-01T00:00:00Z" })
    add("recent", "b", undefined, {
      read: true,
      publishedAt: new Date(Date.now() - 48 * 60 * 60_000 + 1).toISOString(),
    })
    const version = store.contentRoundups.version()
    expect(store.contentRoundups.publishedItems()).toHaveLength(1)
    const execute = vi.fn()
    const trial = new ProcessingTrial({
      store,
      aiConfig: new AIConfigStore("unused"),
      runtimeDir: "unused",
      execute,
    })
    const result = await trial.run(
      { sourceKey: "feed/a", entryId: "old", config: store.automation.effective().config },
      new AbortController().signal,
    )
    expect(result.after.summary).toContain("原始标题 recent")
    expect(result.after.status).toBe("hide")
    expect(store.entry("feed/a", "old")?.read).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 2)
    expect(store.contentRoundups.version()).not.toBe(version)
    expect(store.contentRoundups.publishedItems()).toEqual([])
  })
})

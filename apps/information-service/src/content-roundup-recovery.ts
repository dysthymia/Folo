import type { DatabaseSync } from "node:sqlite"

import type { ArticleRecordSink } from "./article-record-capture"
import { articleRef, recordCommittedArticle } from "./article-record-capture"
import type { RuleContentAutomationPolicy } from "./content-automation-policy"
import { readingEvidence } from "./content-reading-evidence"
import type { ContentRoundupEntity, RoundupBasis } from "./content-roundup-classification"
import type { GroundedRoundupEvent, RoundupMaterial } from "./content-roundup-evidence"
import { groundedRoundupEvent, roundupSourceVersion } from "./content-roundup-evidence"
import type { ContentTagEntry } from "./content-tags"
import { contentTagEligible } from "./content-tags"
import type { SourceEntry } from "./folo"
import { sourceText } from "./service"
import { afterSqliteCommit, sqliteWriteTransaction } from "./sqlite-write"

type Entry = ContentTagEntry & { roundupMaterial: RoundupMaterial }
type Known = GroundedRoundupEvent & { root?: RoundupBasis; recovery?: string }
const pageSize = 8
const peerLimit = 12
const windowMs = 24 * 60 * 60_000
const ruleVersion = "local-grounded-announcement-v1"
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
const identifier = "[A-Z][A-Za-z0-9-]{2,30}"
const vagueObject =
  /^(?:SDK|API|CLI|AI|LLM|MCP|GPU|CPU|RAG|App|Tool|Agent|Framework|Library|Platform|Project|Network|Model|Protocol|System|Wallet|Software|Client|Server|Engine|Plugin|Code|Data|Beta|Alpha)$/iu
const datedOrDisputed =
  /否认|辟谣|传闻|网传|澄清|假设|假如|如果|拟议|尚待|有望|计划|将于|拟于|尚未|并未|并非|并不|没有开源|曾经开源|此前开源|早已开源|回顾|回忆|周年|再次开源|重新开源|第二次开源|开源过|更正|撤回|误传|统计期|上季度|财报|分析师|评论文章|独家分析|深度解读|独立观点|传言|质疑|未获|统计周期|上个月|去年|市场猜测|分析认为|denied|unconfirmed|rumou?r|refut|previously|prospective|plans to|\?|？/iu
const versioned =
  /\bv?\d+\.\d+|\b(?:alpha|beta|preview|release candidate|rc\d+)\b|[初新版]版|测试版|升级版|版本|季度/u
const complete = (m?: RoundupMaterial) =>
  typeof m?.exactKey === "string" &&
  !!m.exactKey &&
  typeof m.excerpt === "string" &&
  typeof m.version === "string" &&
  m.spans?.length === 1 &&
  m.spans[0]?.start === 0 &&
  m.spans[0].end === m.excerpt.length &&
  m.excerpt.length <= 1200
// 只认非通用、可逐字核对的产品名及两篇正文共有的独立技术身份；标签和发布时间只用于索引召回。
function technicalIds(text: string) {
  return new Set(
    text
      .replaceAll(/https?:\/\/[^\s，。]+/giu, " ")
      .match(/\b(?:[A-Z]{2,}\d[\dA-Z]*|[A-Za-z][\w-]{1,24}\.[a-z]{2,12})\b/gu) ?? [],
  )
}
// 双方标题直陈同一动作和对象，且正文逐字刊载带唯一文号/交易号的同一份正式公告。
function identifiedAnnouncement(
  root: Entry,
  pending: Entry,
  known: Known,
  entities: ContentRoundupEntity[],
) {
  const { anchor, subject, action } = known
  const releaseId =
    /(?:公告编号|交易编号|协议编号|announcement (?:no\.|ID)|transaction ID)\s*(?:[:：#]\s*)?([A-Z][A-Z0-9]{1,10}(?:[-/][A-Z0-9]{2,12}){1,4})(?![\w/-])/gu
  const ids = [...anchor.text.matchAll(releaseId)]
  if (ids.length !== 1 || !/\d/u.test(ids[0]![1]!) || anchor.text.length < 36) return
  // 根动作同时指明事件阶段和具名对象。相同公告的批准、签约、交割不能混成同一动作。
  const claim =
    /^(?:完成收购|签署收购协议|启动交付|正式发布|正式推出|acquired|launched|began shipping)\s*([A-Z][A-Za-z0-9-]{2,30}(?: [A-Z][A-Za-z0-9-]{1,30}){0,3})$/u.exec(
      action.text,
    )
  if (!claim || vagueObject.test(claim[1]!) || subject.text.length < 3 || subject.text === claim[1])
    return
  if (!entities.some((e) => e.name === subject.text && e.kind === "organization")) return
  const phrase = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${escape(subject.text)}\\s*${escape(action.text)}(?=$|[，,。：:；;！!])`,
    "u",
  )
  if (
    ![root, pending].every(
      (e) =>
        phrase.test(e.title) &&
        !/周报|月报|季报|年报|月度|季度|年度报告|统计报告|统计公报|统计期|经济指标|weekly report|monthly|quarterly|annual report|economic indicators/iu.test(
          `${e.title} ${e.roundupMaterial.excerpt}`,
        ) &&
        [...e.roundupMaterial.excerpt.matchAll(releaseId)].every((m) => m[1] === ids[0]![1]) &&
        !datedOrDisputed.test(`${e.title} ${e.roundupMaterial.excerpt}`) &&
        !versioned.test(e.title),
    )
  )
    return
  const proof = groundedRoundupEvent(
    pending.roundupMaterial,
    known.name,
    {
      anchor: anchor.text,
      subject: subject.text,
      action: action.text,
      native: true,
      recurring: false,
      occurrence: null,
    },
    entities.map((e) => e.name),
  )
  return proof
    ? {
        proof,
        reading: readingEvidence(pending.roundupMaterial, proof, null, null),
        shared: [ids[0]![1]!],
        method: "identified_announcement",
      }
    : undefined
}

export function recoverReleaseEvidence(
  root: Entry,
  pending: Entry,
  known: Known,
  entities: ContentRoundupEntity[],
) {
  const primary = root.roundupMaterial,
    current = pending.roundupMaterial
  if (
    !known ||
    known.root ||
    known.recovery ||
    known.report ||
    known.occurrence ||
    known.recurring ||
    !complete(primary) ||
    !complete(current) ||
    !known.subject?.text ||
    !known.action?.text ||
    !known.anchor?.text
  )
    return
  // 从已核实起点取动作，反向定位起点和候选各自的原文。不同产品、不同版本或历史引述均不可复用。
  const concrete = new RegExp(
    `^开源\\s*(?:(?:安全协议|协议|软件|项目|工具|框架|数据库|引擎)\\s*)?(${identifier})$`,
    "u",
  )
  if (
    primary.excerpt.slice(known.anchor.start, known.anchor.end) !== known.anchor.text ||
    primary.excerpt.slice(known.subject.start, known.subject.end) !== known.subject.text ||
    primary.excerpt.slice(known.action.start, known.action.end) !== known.action.text ||
    known.subject.start < known.anchor.start ||
    known.subject.end > known.anchor.end ||
    known.action.start < known.anchor.start ||
    known.action.end > known.anchor.end
  )
    return
  const identified = identifiedAnnouncement(root, pending, known, entities)
  if (identified) return identified
  const product = concrete.exec(known.action.text)?.[1]
  if (!product || vagueObject.test(product)) return
  const org = known.subject.text
  if (
    !/^[A-Za-z][A-Za-z0-9 -]{2,45}$/u.test(org) ||
    !entities.some((e) => e.kind === "organization" && e.name === org)
  )
    return
  const stem = org.replace(/\s+(?:Labs|Inc\.?|Foundation|Technologies)$/u, "")
  if (stem.length < 3) return
  const actors = [org, ...(stem === org ? [] : [stem])].map(escape).join("|")
  const object = `(?:(?:安全协议|协议|软件|项目|工具|框架|数据库|引擎)\\s*)?${escape(product)}(?=\\s*[,，。；;！!]|\\s*$)`
  const headline = new RegExp(
    `(?:^|[^A-Za-z0-9_-])(?:${actors})\\s*(?:正式|完全)?开源\\s*${object}`,
    "u",
  )
  if (
    ![root, pending].every(
      (e) =>
        headline.test(e.title) &&
        !datedOrDisputed.test(`${e.title} ${e.roundupMaterial.excerpt}`) &&
        !versioned.test(`${e.title} ${e.roundupMaterial.excerpt}`),
    )
  )
    return
  const earlier = technicalIds(primary.excerpt)
  const shared = [...technicalIds(current.excerpt)].filter(
    (id) => id !== product && id !== org && earlier.has(id),
  )
  if (shared.length < 2 || !current.excerpt.includes(org) || !primary.excerpt.includes(org)) return
  // 只接受明确完成的主谓宾陈述。标点分开的引述能排除新闻导语中的其他机构。
  const announcement = new RegExp(
    `(?:^|[，,：:。；;！!\\n])\\s*((${actors})\\s*(?:已(?:经)?|正式|现已)(?:推出并)?((?:完全|正式)?开源\\s*${object})[。！!]?)`,
    "gu",
  )
  const matches = [...current.excerpt.matchAll(announcement)]
  if (matches.length !== 1) return
  const [, anchor, subject, action] = matches[0]!
  const proof = groundedRoundupEvent(
    current,
    known.name,
    {
      anchor: anchor!,
      subject: subject!,
      action: action!,
      native: true,
      recurring: false,
      occurrence: null,
    },
    entities.map((e) => e.name),
  )
  if (!proof) return
  // 有独立署名声明才将其作为进展；其他内容保留价值待判，使旧卡的阅读回执不能吞掉新来原文。
  const operationalFacts = [
    /运行正常|正常运行|正常运营|运营正常/u,
    /恢复(?:服务|交易|运营)|(?:服务|交易|运营)已?恢复/u,
    /(?:继续|仍将)维护/u,
    /暂停(?:服务|充值|提款)|(?:充值|提款)已?暂停/u,
  ]
  const statements = current.excerpt
    .split(/(?<=[。！？])|\n/u)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.length >= 12 &&
        s.length <= 160 &&
        !primary.excerpt.includes(s) &&
        shared.some((id) => s.startsWith(id)) &&
        operationalFacts.some((fact) => fact.test(s) && !fact.test(primary.excerpt)) &&
        /^[\w.-]+\s*(?:发帖称|发布声明称|确认|公告称)[，,:：]/u.test(s),
    )
  const reading =
    statements.length === 1
      ? readingEvidence(current, proof, null, {
          kind: "development",
          quotes: statements,
          headline: statements[0]!.length <= 48 ? statements[0]! : null,
        })
      : readingEvidence(current, proof, null, null)
  return { proof, reading, shared, method: "open_source_announcement" }
}

export function installPendingRoundupIndex(db: DatabaseSync) {
  // 部分索引按 owner + 隐含 rowid 翻页，明确非事件与已完成事件不会被后台反复遍历。
  db.exec(
    "CREATE INDEX IF NOT EXISTS content_roundup_pending_by_owner ON content_tag_roundup_profiles(owner_id) WHERE event_state='pending' AND event_material_version IS NOT NULL",
  )
}

// 旧库损坏的单条材料不应阻断游标或造成整批重试。只在类型和必要字段都满足时参与匹配。
function json<T>(value: unknown): T | undefined {
  if (typeof value !== "string") return
  try {
    return JSON.parse(value) as T
  } catch {
    return
  }
}
function storedEntry(value: unknown) {
  const entry = json<Entry>(value)
  if (
    !entry ||
    typeof entry.title !== "string" ||
    typeof entry.sourceKey !== "string" ||
    typeof entry.id !== "string" ||
    typeof entry.publishedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(entry.publishedAt) ||
    !Number.isFinite(Date.parse(entry.publishedAt)) ||
    !complete(entry.roundupMaterial)
  )
    return
  return entry
}
const pendingSelect = `SELECT rowid AS n,identity_key,fingerprint,event_material_version,entity_labels
      FROM content_tag_roundup_profiles INDEXED BY content_roundup_pending_by_owner
      WHERE owner_id=? AND event_state='pending' AND event_material_version IS NOT NULL`
export class PendingRoundupRecovery {
  private page?: {
    owner: string
    version: string
    before: number
    due: number
    newest?: number
    exhaustedAt?: number
    sequence?: number
  }
  constructor(
    private db: DatabaseSync,
    private policy: RuleContentAutomationPolicy,
    private audit?: ArticleRecordSink,
  ) {}

  refresh(owner: string, now: number) {
    const dataVersion = this.db.prepare("PRAGMA data_version").get()?.data_version
    const selection = this.policy.roundupSelection()
    if (!selection.running || !selection.enabled) return
    if (!this.page || this.page.owner !== owner || this.page.version !== selection.version)
      this.page = { owner, version: selection.version, before: Number.MAX_SAFE_INTEGER, due: 0 }
    const page = this.page
    if (now < page.due) return
    const fresh =
      page.newest === undefined
        ? []
        : this.db
            .prepare(`${pendingSelect} AND rowid>? ORDER BY rowid LIMIT ?`)
            .all(owner, page.newest, pageSize / 2)
    const sequence = Number(
      this.db
        .prepare("SELECT max(seq) AS n FROM content_roundup_topics WHERE owner_id=?")
        .get(owner)?.n ?? 0,
    )
    // 新帖独享至少半页，按入库顺序推进，不必等待历史扫描。库和作用域均未改时，扫完即休眠。
    const historyDue =
      page.exhaustedAt === undefined ||
      now - page.exhaustedAt >= 30 * 60_000 ||
      (now - page.exhaustedAt >= 5 * 60_000 && sequence !== page.sequence)
    const old = historyDue
      ? this.db
          .prepare(`${pendingSelect} AND rowid<? ORDER BY rowid DESC LIMIT ?`)
          .all(owner, page.before, pageSize - fresh.length)
      : []
    const rows = new Map([...fresh, ...old].map((r) => [r.n, r]))
    let changedDuringRead = false
    for (const row of rows.values()) {
      const pending = this.db
        .prepare(
          `SELECT i.payload,i.labels,i.read_state,rc.checked_at FROM content_tag_items i
        LEFT JOIN content_read_checks rc USING(owner_id,source_key,item_id)
        WHERE i.owner_id=? AND i.identity_key=? AND i.fingerprint=? AND i.status='ready' LIMIT 2`,
        )
        .all(owner, row.identity_key!, row.fingerprint!)
      // 同身份的多个视图可能有不同绑定/读态。此窄通道仅接受能够唯一定位的来源。
      if (pending.length !== 1) continue
      const item = pending[0]!
      const entry = storedEntry(item.payload)
      if (!entry) continue
      entry.read = item.read_state === null ? null : item.read_state === 1
      if (
        Number(item.checked_at) < 0 ||
        !contentTagEligible(entry, now) ||
        !complete(entry.roundupMaterial) ||
        entry.roundupMaterial.version !== row.event_material_version ||
        !/开源|完成收购|签署收购协议|启动交付|正式发布|正式推出|acquired|launched|began shipping/u.test(
          entry.title,
        )
      )
        continue
      const labels = json<{ id: string }[]>(item.labels)
      if (
        !Array.isArray(labels) ||
        !labels.length ||
        labels.length > 4 ||
        labels.some((l) => !l || typeof l.id !== "string")
      )
        continue
      const time = Date.parse(entry.publishedAt)
      const low = new Date(time - windowMs).toISOString(),
        high = new Date(time + windowMs).toISOString()
      const candidates = new Map<string, { source: string; id: string }>()
      let overflow = false
      for (const { id } of labels) {
        const members = this.db
          .prepare(
            `SELECT source_key,item_id FROM content_tag_members INDEXED BY content_tag_reference
          WHERE owner_id=? AND label_id=? AND read_state IN (0,1) AND published_at BETWEEN ? AND ? LIMIT ?`,
          )
          .all(owner, id, low, high, peerLimit + 1)
        if (members.length > peerLimit) {
          overflow = true
          break
        }
        for (const m of members)
          if (m.item_id !== entry.id && m.source_key !== entry.sourceKey)
            candidates.set(JSON.stringify([m.source_key, m.item_id]), {
              source: String(m.source_key),
              id: String(m.item_id),
            })
      }
      if (overflow || candidates.size > peerLimit || !candidates.size) continue
      const entities = json<ContentRoundupEntity[]>(row.entity_labels)
      if (
        !Array.isArray(entities) ||
        entities.length > 16 ||
        entities.some((e) => !e || typeof e.name !== "string")
      )
        continue
      const matches = []
      for (const { source, id } of candidates.values()) {
        const root = this.db
          .prepare(
            `SELECT i.identity_key,i.fingerprint,i.payload,i.read_state,rc.checked_at,p.topic_id,p.event_evidence,p.event_material_version
          FROM content_tag_items i JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint)
          LEFT JOIN content_read_checks rc USING(owner_id,source_key,item_id)
          WHERE i.owner_id=? AND i.source_key=? AND i.item_id=? AND i.status='ready' AND p.event_state='event' AND p.topic_id IS NOT NULL AND p.event_evidence IS NOT NULL`,
          )
          .get(owner, source, id)
        if (!root || root.identity_key === row.identity_key || Number(root.checked_at) < 0) continue
        const original = storedEntry(root.payload)
        const known = json<Known>(root.event_evidence)
        if (
          !original ||
          !known ||
          typeof known.name !== "string" ||
          typeof known.action?.text !== "string" ||
          typeof known.subject?.text !== "string" ||
          typeof known.anchor?.text !== "string"
        )
          continue
        original.read = root.read_state === null ? null : root.read_state === 1
        if (
          !contentTagEligible(original, now) ||
          original.roundupMaterial.version !== root.event_material_version
        )
          continue
        const found = recoverReleaseEvidence(original, entry, known, entities)
        if (found) matches.push({ found, root, original })
      }
      if (new Set(matches.map((m) => m.root.topic_id)).size !== 1) continue
      const { found, root, original } = matches[0]!
      // 原文现有版本必须仍能复算材料指纹。缓存标题与源条目不一致时等待正常同步。
      const current = [entry, original].flatMap((e) => {
        const source = this.db
          .prepare(
            "SELECT body FROM entries WHERE source_key=? AND id=? AND length(CAST(body AS BLOB))<=65536",
          )
          .get(e.sourceKey, e.id)
        const body = json<SourceEntry>(source?.body)
        if (
          !body ||
          !Array.isArray(body.linkedMaterials ?? []) ||
          body.linkedMaterials?.some((m) => !m) ||
          body.id !== e.id ||
          body.sourceKey !== e.sourceKey ||
          body.url !== e.url ||
          body.publishedAt !== e.publishedAt ||
          typeof body.content !== "string" ||
          typeof body.title !== "string" ||
          body.title.normalize("NFKC").replaceAll(/\s+/gu, " ").trim() !== e.title ||
          roundupSourceVersion(body) !== e.roundupMaterial.version ||
          sourceText(body.content ?? "") !== e.roundupMaterial.excerpt
        )
          return []
        return [{ ...body, read: e.read }]
      })
      if (
        current.length !== 2 ||
        !current.every((e) => this.policy.allowsTagging(e)) ||
        !selection.select(current, (e) => e.read ?? undefined).some((g) => g.entries.length === 2)
      )
        continue
      const basis: RoundupBasis = {
        identity: String(root.identity_key),
        fingerprint: String(root.fingerprint),
        version: original.roundupMaterial.version,
        sourceKey: original.sourceKey,
        itemId: original.id,
      }
      sqliteWriteTransaction(this.db, () => {
        // 只在已有确证时申请写锁；其他连接恰好变更主库，整页留给正常的下次有界复核。
        if (this.db.prepare("PRAGMA data_version").get()?.data_version !== dataVersion) {
          changedDuringRead = true
          return
        }
        const result = this.db
          .prepare(
            `UPDATE content_tag_roundup_profiles SET topic_id=?,event_state='event',event_anchor=?,event_evidence=?,reading_evidence=?
        WHERE owner_id=? AND identity_key=? AND fingerprint=? AND event_state='pending' AND event_material_version=?`,
          )
          .run(
            root.topic_id!,
            found.proof.anchor.text,
            JSON.stringify({ ...found.proof, root: basis, recovery: ruleVersion }),
            JSON.stringify({ ...found.reading, observedAt: now }),
            owner,
            row.identity_key!,
            row.fingerprint!,
            row.event_material_version!,
          )
        if (result.changes)
          recordCommittedArticle(this.db, this.audit, owner, () => ({
            execution: "local",
            stage: "event",
            status: "completed",
            rule: ruleVersion,
            version: selection.version,
            refs: [articleRef(entry, entry.roundupMaterial.version)],
            parsed: {
              eventId: root.topic_id,
              basis,
              anchor: found.proof.anchor,
              subject: found.proof.subject,
              action: found.proof.action,
              shared: found.shared,
              method: found.method,
              reading: found.reading,
            },
            action: "依据两篇现存原文恢复至同一发布事件，各自保留来源",
          }))
      })
    }
    if (changedDuringRead) return
    afterSqliteCommit(this.db, () => {
      page.newest =
        page.newest === undefined ? Number(old[0]?.n ?? 0) : Number(fresh.at(-1)?.n ?? page.newest)
      if (historyDue) {
        const more = old.length === pageSize - fresh.length
        page.before = more ? Number(old.at(-1)!.n) : Number.MAX_SAFE_INTEGER
        page.exhaustedAt = more ? undefined : now
        page.sequence = sequence
      }
      page.due = now + 5000
    })
  }
}

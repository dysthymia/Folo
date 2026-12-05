import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { AutomationRule } from "@follow/information-core"

import type { RuleContentAutomationPolicy } from "./content-automation-policy"
import { contentIdentity } from "./content-identity"
import {
  installRoundupClassificationChanges,
  roundupMemberRefs,
  sampleRoundupTopics,
} from "./content-roundup-membership"
import { contentRoundupId, mergeRoundupTopics } from "./content-roundup-topic-merge"
import type {
  ContentStoryReaderChanges,
  ContentStoryReaderState,
} from "./content-story-publications"
import type { ContentTag, ContentTagEntry } from "./content-tags"
import {
  CONTENT_TAG_READ_WINDOW_MS,
  contentTagDisplayLabels,
  contentTagEligible,
} from "./content-tags"
import type { SourceEntry } from "./folo"
import type { GeneratedStoryItem } from "./generated-feeds"
import { sourceText } from "./service"

type Entry = ContentTagEntry &
  Pick<SourceEntry, "feedId" | "feedKind"> & {
    eligible: boolean
    fingerprint: string
    confirmed: Record<string, number>
  }
type Confirmation = {
  ruleKey: string
  sourceKey: string
  id: string
  fingerprint: string
  initialRead: number
}
const proofKey = (rule: string, source: string, id: string) => JSON.stringify([rule, source, id])
// 旧已读的例外精确到规则、标签、来源与当前材料指纹；首次入组时的读态供同一规则核验。
const confirmedSql = `(SELECT json_group_object(p.rule_key,p.initial_read) FROM content_roundup_confirmed p
  WHERE p.owner_id=m.owner_id AND p.label_id=m.label_id AND p.source_key=m.source_key AND p.item_id=m.item_id AND p.fingerprint=t.fingerprint)`
const mayBeConfirmedSql = `EXISTS(SELECT 1 FROM content_roundup_confirmed p WHERE p.owner_id=m.owner_id
  AND p.label_id=m.label_id AND p.source_key=m.source_key AND p.item_id=m.item_id)`
// 升级前的读态要先校准，已经发布的成员继续使用其入组凭据。
const currentReadSql = "CASE WHEN rc.checked_at<0 THEN NULL ELSE m.read_state END"
const readFor = (entry: Entry, ruleKey: string) =>
  entry.confirmed[ruleKey] !== undefined
    ? entry.confirmed[ruleKey] === 1
    : entry.eligible
      ? (entry.read ?? undefined)
      : undefined
type RoundupSource = Pick<Entry, "id" | "sourceKey" | "title" | "url" | "publishedAt"> & {
  description: string
  sourceTitle: string
}
export type ContentRoundup = {
  id: string
  title: string
  revision: number
  updatedAt: string
  sources: RoundupSource[]
}

type RoundupCoverage = {
  storyId: string
  revision: number
  title: string
  itemId: string
  sourceKey: string
}

type Selection = ReturnType<RuleContentAutomationPolicy["roundupSelection"]>
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
// 投影只传轻量字段，正文条件才读取已有标签片段；永不向来源补抓全文。
const entryPayload = (selection: Selection) =>
  selection.readsContent ? "t.payload" : "json_remove(t.payload,'$.content','$.materialVersion')"
type Sortable = Pick<Entry, "publishedAt" | "id" | "sourceKey">
const compare = (a: Sortable, b: Sortable) =>
  Date.parse(b.publishedAt) - Date.parse(a.publishedAt) ||
  a.id.localeCompare(b.id) ||
  a.sourceKey.localeCompare(b.sourceKey)

function groupsForTopic(
  owner: string,
  label: string,
  title: string,
  entries: Entry[],
  selection: Selection,
  proofs?: Confirmation[],
): ContentRoundup[] {
  if (!title || entries.length < 2) return []
  const groups = new Map<string, ContentRoundup>()
  for (const group of selection.select(entries.sort(compare), readFor)) {
    const identities = new Set<string>()
    const ids = new Set<string>()
    const sources: RoundupSource[] = []
    const selected: Entry[] = []
    // 在范围授权之后折叠 List/Feed 镜像和去掉跟踪参数后的原文链接，避免镜像独自成组。
    for (const entry of group.entries) {
      const identity = contentIdentity(entry)
      if (identities.has(identity) || ids.has(entry.id)) continue
      identities.add(identity)
      ids.add(entry.id)
      selected.push(entry)
      const actualSource = entry.feedId
        ? `${entry.feedKind ?? "feed"}/${entry.feedId}`
        : entry.sourceKey
      sources.push({
        id: entry.id,
        sourceKey: entry.sourceKey,
        title: entry.title,
        url: entry.url,
        publishedAt: new Date(entry.publishedAt).toISOString(),
        description: Array.from(sourceText(entry.description ?? "").trim())
          .slice(0, 300)
          .join(""),
        sourceTitle:
          selection.sourceTitles.get(actualSource) ??
          selection.sourceTitles.get(entry.sourceKey) ??
          actualSource,
      })
    }
    if (sources.length < 2) continue
    sources.sort(compare)
    const signature = hash([title, sources])
    // 重叠规则共用一张可见卡片，各自保留已确认成员，撤销其中一条后还能打开另一条。
    if (proofs)
      for (const entry of selected)
        proofs.push({
          ruleKey: group.key,
          sourceKey: entry.sourceKey,
          id: entry.id,
          fingerprint: entry.fingerprint,
          initialRead: Number(readFor(entry, group.key)),
        })
    if (groups.has(signature)) continue
    groups.set(signature, {
      id: contentRoundupId(owner, label, group.key),
      title,
      revision: Number.parseInt(signature.slice(0, 12), 16) || 1,
      updatedAt: sources[0]!.publishedAt,
      sources,
    })
  }
  return [...groups.values()]
}

/** 只读投影已发布的轻量标签索引；成员正文、阅读状态和后台模型队列均独立。 */
export class ContentRoundupStore {
  private cache?: {
    owner: string
    policyVersion: string
    sequence: number
    running: boolean
    enabled: boolean
    pending: Map<string, Confirmation[]>
    expires: Map<string, number>
    nextExpiry: number
    coverage?: RoundupCoverage[]
    topics: Map<string, ContentRoundup[]>
    details: Map<string, ContentRoundup>
    previews: Map<string, Pick<GeneratedStoryItem, "summary" | "sourceKeys">>
  }
  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly policy: RuleContentAutomationPolicy,
  ) {
    db.exec("SAVEPOINT install_content_roundup")
    try {
      const installed = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='content_roundup_topics'")
        .get()
      // 标签成员增删改只标记该主题。首次接纳已有标签，之后每次刷新只查询变更的主题。
      db.exec(`CREATE TABLE IF NOT EXISTS content_roundup_topics(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,label_id TEXT NOT NULL,UNIQUE(owner_id,label_id));
      CREATE INDEX IF NOT EXISTS content_roundup_changes ON content_roundup_topics(owner_id,seq);
      CREATE TABLE IF NOT EXISTS content_roundup_confirmed(
        owner_id TEXT NOT NULL,label_id TEXT NOT NULL,rule_key TEXT NOT NULL,source_key TEXT NOT NULL,item_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,initial_read INTEGER NOT NULL,PRIMARY KEY(owner_id,label_id,source_key,item_id,rule_key));
      CREATE TABLE IF NOT EXISTS content_roundup_reader(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,roundup_id TEXT NOT NULL,
        read_revision INTEGER NOT NULL,collected INTEGER NOT NULL,collected_at TEXT,UNIQUE(owner_id,roundup_id));
      CREATE TABLE IF NOT EXISTS content_roundup_redirects(
        owner_id TEXT NOT NULL,old_id TEXT NOT NULL,roundup_id TEXT NOT NULL,PRIMARY KEY(owner_id,old_id));
      CREATE INDEX IF NOT EXISTS content_roundup_reader_changes ON content_roundup_reader(owner_id,seq);`)
      installRoundupClassificationChanges(db)
      for (const event of ["INSERT", "DELETE"]) {
        const ref = event === "DELETE" ? "OLD" : "NEW"
        // 后台和 HTTP 可在不同进程，确认/撤销也须使对方的只读投影定点失效。
        db.exec(`CREATE TRIGGER IF NOT EXISTS content_roundup_proofs_${event.toLowerCase()} AFTER ${event} ON content_roundup_confirmed BEGIN
          INSERT OR REPLACE INTO content_roundup_topics(owner_id,label_id) VALUES(${ref}.owner_id,${ref}.label_id); END`)
      }
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const ref = event === "DELETE" ? "OLD" : "NEW"
        db.exec(`CREATE TRIGGER IF NOT EXISTS content_roundup_members_${event.toLowerCase()}
        AFTER ${event} ON content_tag_members BEGIN
          INSERT OR REPLACE INTO content_roundup_topics(owner_id,label_id) VALUES(${ref}.owner_id,${ref}.label_id);
        END`)
      }
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const ref = event === "DELETE" ? "OLD" : "NEW"
        // 文章条件依赖的本地材料变化只重算该条目的标签，避免普通处理库写入导致全库重扫。
        db.exec(`CREATE TRIGGER IF NOT EXISTS content_roundup_entries_${event.toLowerCase()}
        AFTER ${event} ON entries BEGIN
          INSERT OR REPLACE INTO content_roundup_topics(owner_id,label_id)
          SELECT owner_id,label_id FROM content_tag_members WHERE owner_id=(SELECT value FROM metadata WHERE key='owner')
            AND source_key=${ref}.source_key AND item_id=${ref}.id;
        END`)
      }
      if (!installed)
        db.exec(
          "INSERT OR IGNORE INTO content_roundup_topics(owner_id,label_id) SELECT owner_id,id FROM content_tag_labels",
        )
      db.exec("RELEASE install_content_roundup")
    } catch (error) {
      db.exec("ROLLBACK TO install_content_roundup; RELEASE install_content_roundup")
      throw error
    }
  }

  private projection() {
    const owner = this.ownerId()
    if (!owner) return undefined
    const selection = this.policy.roundupSelection()
    if (
      this.db.isTransaction ||
      !this.cache ||
      this.cache.owner !== owner ||
      this.cache.policyVersion !== selection.version
    ) {
      this.cache = {
        owner,
        policyVersion: selection.version,
        sequence: 0,
        running: selection.running,
        enabled: selection.enabled,
        pending: new Map(),
        expires: new Map(),
        nextExpiry: Infinity,
        topics: new Map(),
        details: new Map(),
        previews: new Map(),
      }
    }
    const cache = this.cache
    // 事务中的临时修订可回滚且序号可复用，永不将其作为事务外的缓存。
    if (this.db.isTransaction) this.cache = undefined
    if (!selection.enabled) return cache
    const now = Date.now()
    const sequence = Number(
      this.db
        .prepare("SELECT max(seq) AS seq FROM content_roundup_topics WHERE owner_id=?")
        .get(owner)?.seq ?? 0,
    )
    if (sequence === cache.sequence && now < cache.nextExpiry) return cache
    const due =
      now < cache.nextExpiry
        ? []
        : [...cache.expires].filter(([, end]) => end <= now).map(([label]) => label)
    // 一条查询流式读取变更主题；单成员主题跳过 payload 读取，删除最后一个成员也会清空旧投影。
    const rows = this.db
      .prepare(
        `WITH changed(label_id) AS MATERIALIZED (
      SELECT label_id FROM content_roundup_topics WHERE owner_id=:owner AND seq>:sequence
      UNION SELECT value FROM json_each(:due)
    ), ${roundupMemberRefs}, eligible AS MATERIALIZED (
      SELECT m.* FROM refs m WHERE m.read_state=0 OR (m.read_state=1 AND julianday(m.published_at)>=julianday(:cutoff)) OR ${mayBeConfirmedSql}
    ), multiple AS (SELECT label_id FROM eligible GROUP BY label_id HAVING count(*)>=2)
    SELECT c.label_id,l.name,t.fingerprint,${currentReadSql} AS read_state,${confirmedSql} AS confirmed,${entryPayload(selection)} AS payload,
      EXISTS(SELECT 1 FROM content_roundup_confirmed p WHERE p.owner_id=:owner AND p.label_id=c.label_id) AS had_proof
      FROM changed c
    LEFT JOIN content_tag_labels l ON l.owner_id=:owner AND l.id=c.label_id
    LEFT JOIN multiple ON multiple.label_id=c.label_id
    LEFT JOIN eligible m ON m.label_id=multiple.label_id
    LEFT JOIN content_tag_items t ON t.owner_id=m.owner_id AND t.source_key=m.source_key AND t.item_id=m.item_id
    LEFT JOIN content_read_checks rc ON rc.owner_id=m.owner_id AND rc.source_key=m.source_key AND rc.item_id=m.item_id
    ORDER BY c.label_id`,
      )
      .iterate({
        owner,
        sequence: cache.sequence,
        due: JSON.stringify(due),
        cutoff: new Date(now - CONTENT_TAG_READ_WINDOW_MS).toISOString(),
      })
    let label = ""
    let name = ""
    let hadProof = false
    let entries: Entry[] = []
    let next = Infinity
    const finish = () => {
      if (!label) return
      for (const group of cache.topics.get(label) ?? []) {
        cache.details.delete(group.id)
        cache.previews.delete(group.id)
      }
      cache.topics.delete(label)
      const proofs: Confirmation[] = []
      const groups = groupsForTopic(owner, label, name, entries, selection, proofs)
      // 无汇总且从未确认过的单成员主题无需占用待写缓存。
      if (proofs.length || hadProof) cache.pending.set(label, proofs)
      else cache.pending.delete(label)
      if (groups.length) cache.topics.set(label, groups)
      for (const group of groups) {
        cache.details.set(group.id, group)
        cache.previews.set(group.id, {
          summary: group.sources
            .map((source) => source.title)
            .join("\n")
            .slice(0, 600),
          sourceKeys: [...new Set(group.sources.map((source) => source.sourceKey))],
        })
      }
      if (Number.isFinite(next)) cache.expires.set(label, next)
      else cache.expires.delete(label)
    }
    for (const row of rows) {
      if (row.label_id !== label) {
        finish()
        label = String(row.label_id)
        name = String(row.name ?? "")
        hadProof = row.had_proof === 1
        entries = []
        next = Infinity
      }
      if (!row.payload) continue
      const entry = JSON.parse(String(row.payload)) as Entry
      entry.read = row.read_state === null ? null : row.read_state === 1
      entry.fingerprint = String(row.fingerprint)
      entry.confirmed = JSON.parse(String(row.confirmed))
      const published = Date.parse(entry.publishedAt)
      entry.eligible = selection.running && contentTagEligible(entry, now)
      if (published <= now && (entry.eligible || Object.keys(entry.confirmed).length)) {
        entries.push(entry)
        const end = published + CONTENT_TAG_READ_WINDOW_MS + 1
        if (entry.read && end > now) next = Math.min(next, end)
      } else if (published > now) next = Math.min(next, published)
    }
    finish()
    cache.coverage = undefined
    cache.sequence = sequence
    cache.nextExpiry = Infinity
    for (const end of cache.expires.values()) cache.nextExpiry = Math.min(cache.nextExpiry, end)
    return cache
  }

  version() {
    const cache = this.projection()
    if (!cache) return ""
    const state = this.db
      .prepare("SELECT max(seq) AS seq FROM content_roundup_reader WHERE owner_id=?")
      .get(cache.owner)
    return JSON.stringify([
      cache.owner,
      cache.policyVersion,
      cache.sequence,
      cache.nextExpiry,
      state?.seq ?? 0,
    ])
  }

  // 只从维护入口合并经过核实的主题，读取时间线或打开文章时不改标签。
  mergeTopics(canonicalId: string, aliases: readonly string[]) {
    const nested = this.db.isTransaction
    this.db.exec(nested ? "SAVEPOINT merge_roundup_topics" : "BEGIN IMMEDIATE")
    try {
      const owner = this.ownerId()
      if (!owner) throw new Error("owner_required")
      const result = mergeRoundupTopics(
        this.db,
        owner,
        canonicalId,
        aliases,
        this.policy.roundupSelection().ruleIds,
        () => this.projection()!.details,
      )
      this.db.exec(nested ? "RELEASE merge_roundup_topics" : "COMMIT")
      return result
    } catch (error) {
      this.db.exec(
        nested ? "ROLLBACK TO merge_roundup_topics; RELEASE merge_roundup_topics" : "ROLLBACK",
      )
      throw error
    }
  }

  private findRoundup(id: string, revision?: number) {
    const cache = this.projection()
    if (!cache) return null
    let detail = cache.details.get(id)
    if (!detail) {
      const alias = this.db
        .prepare("SELECT roundup_id FROM content_roundup_redirects WHERE owner_id=? AND old_id=?")
        .get(cache.owner, id)
      if (alias) detail = cache.details.get(String(alias.roundup_id))
    }
    return detail && (revision === undefined || revision === detail.revision) ? detail : null
  }

  detail(id: string, revision?: number) {
    const roundup = this.findRoundup(id, revision)
    if (!roundup) return null
    // 仅在打开详情时批量读取成员已有的标签，不将展示用标签计入汇总修订或读态。
    const refs = roundup.sources.map(({ sourceKey, id }) => ({ sourceKey, id }))
    const rows = this.db
      .prepare(
        `SELECT t.labels,p.section,p.entity_labels FROM json_each(?) AS ref
         LEFT JOIN content_tag_items t ON t.owner_id=? AND t.status='ready'
           AND t.source_key=json_extract(ref.value,'$.sourceKey') AND t.item_id=json_extract(ref.value,'$.id')
         LEFT JOIN content_tag_roundup_profiles p ON p.owner_id=t.owner_id AND p.identity_key=t.identity_key AND p.fingerprint=t.fingerprint
         ORDER BY ref.key`,
      )
      .all(JSON.stringify(refs), this.ownerId())
    return {
      ...roundup,
      // 阅读器校验请求身份，旧书签仍以原 ID 接收同一份最新内容和修订。
      id,
      sources: roundup.sources.map((source, index) => {
        const row = rows[index]
        const narrow: ContentTag[] = JSON.parse(String(row?.labels ?? "[]"))
        const entities: ContentTag[] = JSON.parse(String(row?.entity_labels ?? "[]"))
        // 展示层读取角度与实体。更正小标题无需把已读汇总再标成未读。
        return {
          ...source,
          ...(row?.section ? { section: String(row.section) } : {}),
          labels: contentTagDisplayLabels(narrow, entities),
        }
      }),
    }
  }

  previewSample(sourceKey: string, id: string) {
    const owner = this.ownerId()
    if (!owner) return null
    // 后台预取的样本可能仅在标签库，未打标签的阅读列表样本则取本地存储的简介。
    const row = this.db
      .prepare(
        `SELECT json_extract(payload,'$.title') AS title, json_extract(payload,'$.description') AS description
      FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?
      UNION ALL SELECT json_extract(body,'$.title'),json_extract(body,'$.description') FROM entries WHERE source_key=? AND id=? LIMIT 1`,
      )
      .get(owner, sourceKey, id, sourceKey, id)
    return row
      ? { title: String(row.title ?? ""), text: sourceText(String(row.description ?? "")) }
      : null
  }

  // 草稿试运行仅点读样本已完成的标签及同标签候选，不补抓正文、不写模型账本。
  preview(sourceKey: string, id: string, rules: readonly AutomationRule[]) {
    const owner = this.ownerId()
    if (!owner) return []
    const now = Date.now()
    const selection = this.policy.roundupSelection(rules)
    const rows = this.db
      .prepare(
        `WITH ${sampleRoundupTopics}, ${roundupMemberRefs}
      SELECT l.id,l.name,t.fingerprint,${currentReadSql} AS read_state,${confirmedSql} AS confirmed,${entryPayload(selection)} AS payload FROM refs m
      JOIN content_tag_labels l ON l.owner_id=m.owner_id AND l.id=m.label_id
      JOIN content_tag_items t ON t.owner_id=m.owner_id AND t.source_key=m.source_key AND t.item_id=m.item_id
      LEFT JOIN content_read_checks rc ON rc.owner_id=m.owner_id AND rc.source_key=m.source_key AND rc.item_id=m.item_id
      WHERE t.status='ready' AND (m.read_state=0 OR (m.read_state=1 AND julianday(m.published_at)>=julianday(:cutoff)) OR ${mayBeConfirmedSql})
        AND julianday(m.published_at)<=julianday(:now)`,
      )
      .all({
        owner,
        source: sourceKey,
        item: id,
        cutoff: new Date(now - CONTENT_TAG_READ_WINDOW_MS).toISOString(),
        now: new Date(now).toISOString(),
      })
    const topics = new Map<string, { title: string; entries: Entry[] }>()
    for (const row of rows) {
      const label = String(row.id)
      const topic = topics.get(label) ?? { title: String(row.name), entries: [] }
      const entry = JSON.parse(String(row.payload)) as Entry
      entry.read = row.read_state === null ? null : row.read_state === 1
      entry.fingerprint = String(row.fingerprint)
      entry.confirmed = JSON.parse(String(row.confirmed))
      entry.eligible = contentTagEligible(entry, now)
      topic.entries.push(entry)
      topics.set(label, topic)
    }
    return [...topics].flatMap(([label, topic]) =>
      groupsForTopic(owner, label, topic.title, topic.entries, selection).filter((group) =>
        group.sources.some((source) => source.id === id && source.sourceKey === sourceKey),
      ),
    )
  }

  coverage() {
    const cache = this.projection()
    if (!cache?.running) return []
    // 同一投影的时间线分页直接复用成员关系，不重复遍历所有原文。
    return (cache.coverage ??= [...cache.details.values()].flatMap((group) =>
      group.sources.map((source) => ({
        storyId: group.id,
        revision: group.revision,
        title: group.title,
        itemId: source.id,
        sourceKey: source.sourceKey,
      })),
    ))
  }

  // 仅后台在隐藏对账之前调用。事务内新增的证明可由 outbox 触发器原子接收，GET 从不写证明。
  confirmMembers(): RoundupCoverage[] {
    const cache = this.projection()
    if (!cache) return []
    if (cache.enabled && !cache.running) return []
    if (
      !cache.enabled &&
      !this.db
        .prepare("SELECT 1 FROM content_roundup_confirmed WHERE owner_id=? LIMIT 1")
        .get(cache.owner)
    )
      return []
    const coverage = this.coverage()
    if (cache.enabled && !cache.pending.size) return coverage
    // 独立轮询先占写锁再复核版本，避免另一个进程在核对与确认之间插入新修订。
    const nested = this.db.isTransaction
    const commit = nested ? "RELEASE confirm_roundup" : "COMMIT"
    const rollback = nested ? "ROLLBACK TO confirm_roundup; RELEASE confirm_roundup" : "ROLLBACK"
    this.db.exec(nested ? "SAVEPOINT confirm_roundup" : "BEGIN IMMEDIATE")
    try {
      // 另一进程可能刚刚改了标签或规则；旧计划不落库，下次后台轮询会重算。
      const seq = Number(
        this.db
          .prepare("SELECT max(seq) AS n FROM content_roundup_topics WHERE owner_id=?")
          .get(cache.owner)?.n ?? 0,
      )
      if (
        (cache.enabled && seq !== cache.sequence) ||
        cache.owner !== this.ownerId() ||
        this.policy.roundupSelection().version !== cache.policyVersion ||
        Date.now() >= cache.nextExpiry
      ) {
        this.db.exec(commit)
        return []
      }
      if (!cache.enabled) {
        this.db.prepare("DELETE FROM content_roundup_confirmed WHERE owner_id=?").run(cache.owner)
        this.db.exec(commit)
        return []
      }
      const installed = this.db.prepare(
        "SELECT * FROM content_roundup_confirmed WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))",
      )
      const remove = this.db.prepare(
        "DELETE FROM content_roundup_confirmed WHERE owner_id=? AND label_id=? AND rule_key=? AND source_key=? AND item_id=?",
      )
      const insert = this.db.prepare(
        "INSERT INTO content_roundup_confirmed(owner_id,label_id,rule_key,source_key,item_id,fingerprint,initial_read) VALUES(?,?,?,?,?,?,?)",
      )
      // 暂无汇总的标签也可能刚失去资格；批量读取已确认记录，避免首次启动对每个空主题单独查询。
      const labels = [...cache.pending.keys()]
      for (let offset = 0; offset < labels.length; offset += 100) {
        const batch = labels.slice(offset, offset + 100)
        const wanted = new Map(
          batch.map((label) => [
            label,
            new Map(
              (cache.pending.get(label) ?? []).map((proof) => [
                proofKey(proof.ruleKey, proof.sourceKey, proof.id),
                proof,
              ]),
            ),
          ]),
        )
        for (const row of installed.all(cache.owner, JSON.stringify(batch))) {
          const label = String(row.label_id)
          const key = proofKey(String(row.rule_key), String(row.source_key), String(row.item_id))
          const proof = wanted.get(label)?.get(key)
          if (
            proof &&
            proof.fingerprint === row.fingerprint &&
            proof.initialRead === row.initial_read
          )
            wanted.get(label)!.delete(key)
          else remove.run(cache.owner, label, row.rule_key!, row.source_key!, row.item_id!)
        }
        for (const [label, additions] of wanted)
          for (const proof of additions.values())
            insert.run(
              cache.owner,
              label,
              proof.ruleKey,
              proof.sourceKey,
              proof.id,
              proof.fingerprint,
              proof.initialRead,
            )
      }
      this.db.exec(commit)
      cache.pending.clear()
      return coverage
    } catch (error) {
      this.db.exec(rollback)
      throw error
    }
  }

  readerState(
    id: string,
    changes?: ContentStoryReaderChanges,
  ): (ContentStoryReaderState & { revision: number }) | null {
    const owner = this.ownerId()
    const detail = this.findRoundup(id, changes?.revision)
    if (!owner || !detail) return null
    const row = this.db
      .prepare("SELECT * FROM content_roundup_reader WHERE owner_id=? AND roundup_id=?")
      .get(owner, detail.id)
    let readRevision = Number(row?.read_revision ?? 0)
    let collected = row?.collected === 1
    let collectedAt = row?.collected_at ? String(row.collected_at) : null
    if (changes?.read !== undefined) readRevision = changes.read ? detail.revision : 0
    if (changes?.collected !== undefined) {
      collected = changes.collected
      collectedAt = collected ? (collectedAt ?? new Date().toISOString()) : null
    }
    // 只有显式操作写私人卡片状态，哈希修订只按相等判定，旧回执不能覆盖更新后的成员。
    if (
      changes &&
      (readRevision !== Number(row?.read_revision ?? 0) || collected !== (row?.collected === 1))
    )
      this.db
        .prepare(
          "INSERT OR REPLACE INTO content_roundup_reader(owner_id,roundup_id,read_revision,collected,collected_at) VALUES(?,?,?,?,?)",
        )
        .run(owner, detail.id, readRevision, Number(collected), collectedAt)
    return {
      storyId: id,
      revision: detail.revision,
      read: readRevision === detail.revision,
      readRevision,
      collected,
      collectedAt,
      hasImportantUpdate: readRevision > 0 && readRevision !== detail.revision,
    }
  }

  publishedItems(): GeneratedStoryItem[] {
    const cache = this.projection()
    if (!cache?.details.size) return []
    const states = new Map(
      this.db
        .prepare("SELECT * FROM content_roundup_reader WHERE owner_id=?")
        .all(cache.owner)
        .map((row) => [String(row.roundup_id), row]),
    )
    return [...cache.details.values()].map((detail) => {
      const state = states.get(detail.id)
      const readRevision = Number(state?.read_revision ?? 0)
      return {
        kind: "story",
        origin: "generated",
        generatedFeedId: "generated:events",
        id: detail.id,
        storyId: detail.id,
        revision: detail.revision,
        substantiveRevision: detail.revision,
        title: detail.title,
        ...cache.previews.get(detail.id)!,
        publishedAt: detail.updatedAt,
        updatedAt: detail.updatedAt,
        read: readRevision === detail.revision,
        collected: state?.collected === 1,
        collectedAt: state?.collected_at ? String(state.collected_at) : null,
        hasImportantUpdate: readRevision > 0 && readRevision !== detail.revision,
        materialCount: detail.sources.length,
        topics: [detail.title],
      }
    })
  }
}

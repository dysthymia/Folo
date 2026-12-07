import type { DatabaseSync } from "node:sqlite"

import { z } from "zod"

import type { ReadingEvidence } from "./content-reading-evidence"
import { readingSelection } from "./content-reading-evidence"
import type { EventBinding, GroundedRoundupEvent } from "./content-roundup-evidence"
import { matchesRoundupEvent, roundupEventSchema } from "./content-roundup-evidence"
import type { ContentTag, ContentTagEntry, ContentTagJob } from "./content-tags"

// 模型、波次校准和缓存共享同一份有界协议；明确无主事件和无实体分别使用 null 与空数组。
export const contentRoundupTitleSchema = z.string().min(1).max(60).nullable()
const entitiesSchema = z.array(z.string().min(1).max(60)).max(8)
export const contentRoundupClassificationSchema = z
  .object({
    topic: contentRoundupTitleSchema,
    event: roundupEventSchema.nullable().optional(),
    needsEvidence: z.boolean().optional(),
    reading: readingSelection.nullable().optional(),
    section: contentRoundupTitleSchema,
    people: entitiesSchema,
    organizations: entitiesSchema,
  })
  .strict()
export type ContentRoundupClassification = z.infer<typeof contentRoundupClassificationSchema>
export type ContentRoundupEntity = ContentTag & { kind: "person" | "organization" }
export type RoundupBasis = {
  identity: string
  fingerprint: string
  version: string
  sourceKey: string
  itemId: string
}
export type BoundEvent = ContentTag & { basis?: RoundupBasis }
export type ConfirmedRoundupBasis = (
  owner: string,
  id: string,
  basis: RoundupBasis,
  entry: ContentTagEntry,
  now: number,
) => boolean
export type ContentRoundupCandidate = {
  basis?: RoundupBasis
  reportKey?: string
  id?: string
  occurrence?: string | null
  topic: string
  sections: string[]
  examples: { title: string; publishedAt: string; description: string }[]
}

// 跨来源即使没有相同标题，也能用明确文号召回。发行机关与文号的完整匹配仍在正文复核。
function bulletinTerms(text: string) {
  const codes = text.matchAll(
    /(?:报告编号|公告编号|公报编号|通告编号|(?:report|release|bulletin)\s+(?:no\.?|number|id))\s*(?:[:：#]\s*)?([a-z\d][\w./-]{2,68}[a-z\d])/giu,
  )
  const terms: string[] = []
  for (const match of codes) {
    terms.push(`bulletin:${match[1]!.toUpperCase()}`)
    if (terms.length === 4) break
  }
  return terms
}
// 归属按已付费的材料版本保存；旧库没有归属行和新模型明确给出空主题的含义不同。
export class ContentRoundupProfiles {
  constructor(
    private readonly db: DatabaseSync,
    private readonly terms: (text: string) => string[],
    private readonly confirmedBasis?: ConfirmedRoundupBasis,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_tag_roundup_profiles (
        owner_id TEXT NOT NULL,identity_key TEXT NOT NULL,fingerprint TEXT NOT NULL,
        topic_id TEXT,section TEXT,entity_labels TEXT NOT NULL,
        PRIMARY KEY(owner_id,identity_key,fingerprint)
      );
      CREATE INDEX IF NOT EXISTS content_tag_roundup_topic ON content_tag_roundup_profiles(owner_id,topic_id);
      CREATE TABLE IF NOT EXISTS content_tag_roundup_terms (
        owner_id TEXT NOT NULL,term TEXT NOT NULL,identity_key TEXT NOT NULL,fingerprint TEXT NOT NULL,
        published_at TEXT NOT NULL,PRIMARY KEY(owner_id,identity_key,fingerprint,term)
      );
      CREATE INDEX IF NOT EXISTS content_tag_roundup_lookup
        ON content_tag_roundup_terms(owner_id,term,published_at DESC);
    `)
    // 老库的 NULL 只用于读取已确认卡片，升级不猜测旧标签归属，也不触发重新打标签。
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(content_tag_roundup_profiles)")
        .all()
        .map((row) => row.name),
    )
    for (const column of [
      "event_state",
      "event_material_version",
      "event_anchor",
      "event_occurrence",
      "event_evidence",
      "reading_evidence",
    ]) {
      if (!columns.has(column))
        db.exec(`ALTER TABLE content_tag_roundup_profiles ADD COLUMN ${column} TEXT`)
    }
  }

  save(
    job: ContentTagJob,
    topic: ContentTag | undefined,
    section: string | null,
    entities: readonly ContentRoundupEntity[],
    state: "event" | "pending" | "none",
    evidence: GroundedRoundupEvent | null,
    root?: RoundupBasis,
    reading?: ReadingEvidence,
  ) {
    const anchor = evidence?.anchor.text ?? null
    const occurrence = evidence?.occurrence ?? null
    const key = [job.owner, job.identity, job.fingerprint] as const
    this.db
      .prepare(
        `INSERT INTO content_tag_roundup_profiles(owner_id,identity_key,fingerprint,topic_id,section,entity_labels,
      event_state,event_material_version,event_anchor,event_occurrence,event_evidence,reading_evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner_id,identity_key,fingerprint) DO UPDATE SET topic_id=excluded.topic_id,
      section=excluded.section,entity_labels=excluded.entity_labels,event_state=excluded.event_state,
      event_material_version=excluded.event_material_version,event_anchor=excluded.event_anchor,event_occurrence=excluded.event_occurrence,event_evidence=excluded.event_evidence,reading_evidence=CASE WHEN excluded.reading_evidence IS NOT NULL
        AND event_material_version=excluded.event_material_version
        AND json_remove(reading_evidence,'$.observedAt')=json_remove(excluded.reading_evidence,'$.observedAt')
        THEN reading_evidence ELSE excluded.reading_evidence END`,
      )
      .run(
        ...key,
        topic?.id ?? null,
        topic ? section : null,
        JSON.stringify(entities),
        state,
        job.roundupMaterial?.version ?? null,
        anchor,
        occurrence,
        evidence ? JSON.stringify({ ...evidence, root }) : null,
        reading ? JSON.stringify({ ...reading, observedAt: Date.now() }) : null,
      )
    this.db
      .prepare(
        "DELETE FROM content_tag_roundup_terms WHERE owner_id=? AND identity_key=? AND fingerprint=?",
      )
      .run(...key)
    if (!topic) return
    // 原文引句可为没有实质标题的短帖提供交集，和标题共享原有的 32 个词项预算。
    const terms = new Set([
      ...(evidence?.report
        ? evidence.report.key.startsWith("bulletin:")
          ? bulletinTerms(evidence.report.text)
          : [evidence.report.key]
        : []),
      ...this.terms(topic.name).slice(0, 24),
      ...entities.flatMap(({ name }) => this.terms(name).slice(0, 8)),
      ...this.terms(section ?? "").slice(0, 12),
      ...this.terms(anchor ?? "").slice(0, 16),
      ...this.terms(job.entry.title).slice(0, anchor ? 16 : 32),
    ])
    const write = this.db.prepare("INSERT INTO content_tag_roundup_terms VALUES(?,?,?,?,?)")
    for (const term of terms)
      write.run(job.owner, term, job.identity, job.fingerprint, job.entry.publishedAt)
  }

  // 用精确主键及原文版本复核模型看到的起点，发布事务内再次检查撤回、换源和跨期冲突。
  private binding(
    owner: string,
    id: string,
    basis: RoundupBasis,
    allows: (entry: ContentTagEntry) => boolean,
    now = Date.now(),
  ): EventBinding | null {
    const row = this.db
      .prepare(
        `SELECT c.name,i.payload,p.event_occurrence,json_extract(p.event_evidence,'$.report.key') AS report_key
      FROM content_tag_roundup_profiles p JOIN content_tag_items i ON i.owner_id=p.owner_id AND i.identity_key=p.identity_key AND i.fingerprint=p.fingerprint
      JOIN content_tag_labels l ON l.owner_id=p.owner_id AND l.id=p.topic_id
      LEFT JOIN content_tag_aliases a ON a.owner_id=l.owner_id AND a.label_id=l.id
      JOIN content_tag_labels c ON c.owner_id=l.owner_id AND c.id=coalesce(a.canonical_id,l.id)
      WHERE p.owner_id=? AND p.identity_key=? AND p.fingerprint=? AND p.event_material_version=?
      AND c.id=? AND i.source_key=? AND i.item_id=? AND i.status='ready' AND p.event_state='event' AND p.event_evidence IS NOT NULL
      AND p.event_material_version=json_extract(i.payload,'$.roundupMaterial.version')`,
      )
      .get(
        owner,
        basis.identity,
        basis.fingerprint,
        basis.version,
        id,
        basis.sourceKey,
        basis.itemId,
      )
    if (!row) return null
    const entry = JSON.parse(String(row.payload)) as ContentTagEntry
    if (!allows(entry) && !this.confirmedBasis?.(owner, id, basis, entry, now)) return null
    return {
      name: String(row.name),
      occurrence: row.event_occurrence ? String(row.event_occurrence) : null,
      reportKey: row.report_key ? String(row.report_key) : null,
    }
  }

  accepts(
    owner: string,
    group: BoundEvent,
    topic: string,
    proof: GroundedRoundupEvent,
    allows: (entry: ContentTagEntry) => boolean,
  ) {
    const target = group.basis && this.binding(owner, group.id, group.basis, allows)
    if (!target || target.name !== group.name || !matchesRoundupEvent(proof, topic, target))
      return false
    if (!proof.recurring || (!proof.occurrence && !proof.report)) return true
    // 起点只有文号或只有期次时，也要拒绝与现有有效成员互相冲突的显式标识。
    const key = proof.report?.key ?? null
    const conflict = this.db
      .prepare(
        `SELECT 1 FROM content_tag_roundup_profiles p
      WHERE owner_id=? AND topic_id=? AND event_state='event' AND
      ((event_occurrence IS NOT NULL AND event_occurrence<>?) OR json_extract(event_evidence,'$.report.key')<>?)
      AND EXISTS(SELECT 1 FROM content_tag_items i WHERE i.owner_id=p.owner_id AND i.identity_key=p.identity_key
        AND i.fingerprint=p.fingerprint AND i.status='ready' AND json_extract(i.payload,'$.roundupMaterial.version')=p.event_material_version) LIMIT 1`,
      )
      .get(owner, group.id, proof.occurrence, key)
    return !conflict
  }

  candidates(
    owner: string,
    jobs: readonly ContentTagJob[],
    now: number,
    windowMs: number,
    allows: (entry: ContentTagEntry) => boolean,
  ): ContentRoundupCandidate[] {
    const perEntry = jobs
      .filter((job) => job.owner === owner)
      .map(({ entry, roundupMaterial }) => {
        const headline = this.terms(`${entry.title} ${entry.description ?? ""}`)
        if (!roundupMaterial) return headline.slice(0, 32)
        // 先给可信正文留出位置，再用标题、简介和剩余正文补齐每篇原有的额度。
        const original = this.terms(roundupMaterial.excerpt)
        return [
          ...new Set([
            ...(roundupMaterial.links ?? []).map((link) => link.url),
            ...bulletinTerms(roundupMaterial.excerpt),
            ...original.slice(0, 16),
            ...headline,
            ...original,
          ]),
        ].slice(0, 32)
      })
    // 整波共用预算时轮流取每篇的词，后面的批次也能贡献自己的检索线索。
    const terms = new Set<string>()
    for (let index = 0; index < 32 && terms.size < 128; index++) {
      for (const words of perEntry) {
        const term = words[index]
        if (term) terms.add(term)
        if (terms.size >= 128) break
      }
    }
    if (!terms.size) return []
    const end = new Date(now).toISOString()
    const cutoff = new Date(now - windowMs).toISOString()
    const lookup = this.db.prepare(`SELECT identity_key,fingerprint FROM content_tag_roundup_terms
      WHERE owner_id=? AND term=? AND published_at<=? ORDER BY published_at DESC LIMIT 32`)
    const hits = new Map<string, { identity: string; fingerprint: string; score: number }>()
    // 每词只读取最近的有限材料，罕见交集优先；热词也不会使一次调用读取整个历史库。
    for (const term of terms) {
      const rows = lookup.all(owner, term, end)
      for (const row of rows) {
        const identity = String(row.identity_key)
        const fingerprint = String(row.fingerprint)
        const key = JSON.stringify([identity, fingerprint])
        const hit = hits.get(key) ?? { identity, fingerprint, score: 0 }
        hit.score += 1 / Math.sqrt(rows.length)
        hits.set(key, hit)
      }
    }
    if (!hits.size) return []
    // 身份、指纹和 ready 状态都匹配才是仍可使用的材料。镜像以实际来源逐条核对读态与规则。
    const rows = this.db
      .prepare(
        `SELECT c.id AS event_id,c.name AS topic,p.section,p.event_anchor,p.event_occurrence,p.event_evidence,p.event_material_version,i.payload,i.published_at,
        json_extract(h.value,'$.score') AS score,p.identity_key,p.fingerprint
      FROM json_each(?) h
      CROSS JOIN content_tag_roundup_profiles p
      JOIN content_tag_labels l ON l.owner_id=p.owner_id AND l.id=p.topic_id
      LEFT JOIN content_tag_aliases a ON a.owner_id=l.owner_id AND a.label_id=l.id
      JOIN content_tag_labels c ON c.owner_id=l.owner_id AND c.id=coalesce(a.canonical_id,l.id)
      CROSS JOIN content_tag_items i INDEXED BY content_tag_exact
      WHERE p.owner_id=? AND p.identity_key=json_extract(h.value,'$.identity')
        AND p.fingerprint=json_extract(h.value,'$.fingerprint')
        AND i.owner_id=p.owner_id AND i.identity_key=p.identity_key AND i.fingerprint=p.fingerprint
        AND p.event_state='event' AND p.event_evidence IS NOT NULL AND p.event_material_version=json_extract(i.payload,'$.roundupMaterial.version')
        AND i.status='ready' AND i.published_at<=? AND (i.read_state=0 OR (i.read_state=1 AND i.published_at>=?))
      ORDER BY score DESC,i.published_at DESC,p.identity_key,p.fingerprint`,
      )
      .all(JSON.stringify([...hits.values()]), owner, end, cutoff)
    const topics = new Map<string, ContentRoundupCandidate>()
    const seen = new Set<string>()
    for (const row of rows) {
      const key = JSON.stringify([row.identity_key, row.fingerprint])
      if (seen.has(key)) continue
      const topic = String(row.topic)
      const id = String(row.event_id)
      if (!topics.has(id) && topics.size >= 24) continue
      const entry = JSON.parse(String(row.payload)) as ContentTagEntry
      if (!allows(entry)) continue
      seen.add(key)
      const candidate: ContentRoundupCandidate = topics.get(id) ?? {
        id,
        topic,
        occurrence: row.event_occurrence ? String(row.event_occurrence) : null,
        sections: [],
        examples: [],
      }
      // 首篇凭据作为整个事件的比较基准，不能由中间成员逐步换成另一次发生。
      if (!topics.has(id)) {
        const evidence = row.event_evidence
          ? (JSON.parse(String(row.event_evidence)) as GroundedRoundupEvent & {
              root?: RoundupBasis
            })
          : null
        const basis = evidence?.root ?? {
          identity: String(row.identity_key),
          fingerprint: String(row.fingerprint),
          version: String(row.event_material_version),
          sourceKey: entry.sourceKey,
          itemId: entry.id,
        }
        const root = evidence?.root
          ? this.binding(owner, id, basis, allows, now)
          : { occurrence: candidate.occurrence, reportKey: evidence?.report?.key }
        if (!root) continue
        candidate.occurrence = root.occurrence
        if (root.reportKey) candidate.reportKey = root.reportKey
        candidate.basis = basis
      }
      const section = row.section && String(row.section)
      if (section && candidate.sections.length < 8 && !candidate.sections.includes(section))
        candidate.sections.push(section)
      if (candidate.examples.length < 2)
        candidate.examples.push({
          title: entry.title.slice(0, 200),
          description: String(row.event_anchor).slice(0, 200),
          publishedAt: entry.publishedAt,
        })
      topics.set(id, candidate)
    }
    return [...topics.values()]
  }
}

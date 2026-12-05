import type { DatabaseSync } from "node:sqlite"

import { z } from "zod"

import type { ContentTag, ContentTagEntry, ContentTagJob } from "./content-tags"
import { sourceText } from "./service"

// 模型、波次校准和缓存共享同一份有界协议；明确无主事件和无实体分别使用 null 与空数组。
export const contentRoundupTitleSchema = z.string().min(1).max(60).nullable()
const entitiesSchema = z.array(z.string().min(1).max(60)).max(8)
export const contentRoundupClassificationSchema = z
  .object({
    topic: contentRoundupTitleSchema,
    section: contentRoundupTitleSchema,
    people: entitiesSchema,
    organizations: entitiesSchema,
  })
  .strict()
export type ContentRoundupClassification = z.infer<typeof contentRoundupClassificationSchema>
export type ContentRoundupEntity = ContentTag & { kind: "person" | "organization" }
export type ContentRoundupCandidate = {
  topic: string
  sections: string[]
  examples: { title: string; publishedAt: string; description: string }[]
}

// 归属按已付费的材料版本保存；旧库没有归属行和新模型明确给出空主题的含义不同。
export class ContentRoundupProfiles {
  constructor(
    private readonly db: DatabaseSync,
    private readonly terms: (text: string) => string[],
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
  }

  save(
    job: ContentTagJob,
    topic: ContentTag | undefined,
    section: string | null,
    entities: readonly ContentRoundupEntity[],
  ) {
    const key = [job.owner, job.identity, job.fingerprint] as const
    this.db
      .prepare(
        `INSERT INTO content_tag_roundup_profiles VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner_id,identity_key,fingerprint) DO UPDATE SET topic_id=excluded.topic_id,
      section=excluded.section,entity_labels=excluded.entity_labels`,
      )
      .run(...key, topic?.id ?? null, topic ? section : null, JSON.stringify(entities))
    this.db
      .prepare(
        "DELETE FROM content_tag_roundup_terms WHERE owner_id=? AND identity_key=? AND fingerprint=?",
      )
      .run(...key)
    if (!topic) return
    // 主题、人物机构和文章标题各自提供线索，分配独立词数避免长标题挤掉关键实体。
    const terms = new Set([
      ...this.terms(topic.name).slice(0, 24),
      ...entities.flatMap(({ name }) => this.terms(name).slice(0, 8)),
      ...this.terms(section ?? "").slice(0, 12),
      ...this.terms(job.entry.title).slice(0, 32),
    ])
    const write = this.db.prepare("INSERT INTO content_tag_roundup_terms VALUES(?,?,?,?,?)")
    for (const term of terms)
      write.run(job.owner, term, job.identity, job.fingerprint, job.entry.publishedAt)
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
      .map(({ entry }) => this.terms(`${entry.title} ${entry.description ?? ""}`).slice(0, 32))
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
        `SELECT c.name AS topic,p.section,i.payload,i.published_at,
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
      if (!topics.has(topic) && topics.size >= 24) continue
      const entry = JSON.parse(String(row.payload)) as ContentTagEntry
      if (!allows(entry)) continue
      seen.add(key)
      const candidate = topics.get(topic) ?? { topic, sections: [], examples: [] }
      const section = row.section && String(row.section)
      if (section && candidate.sections.length < 8 && !candidate.sections.includes(section))
        candidate.sections.push(section)
      if (candidate.examples.length < 2)
        candidate.examples.push({
          title: entry.title.slice(0, 200),
          description: sourceText(entry.description ?? "").slice(0, 200),
          publishedAt: entry.publishedAt,
        })
      topics.set(topic, candidate)
    }
    return [...topics.values()]
  }
}

import type { DatabaseSync } from "node:sqlite"

import type { ContentAutomationPolicy } from "./content-automation-policy"
import type { ContentDedupeItem } from "./content-dedupe"
import type { ContentStoryDigest } from "./content-stories"
import { contentStoryMaterials } from "./content-stories"
import type { GeneratedStoryItem } from "./generated-feeds"

export type ContentStoryReaderChanges = {
  read?: boolean
  collected?: boolean
  revision?: number
}
export type ContentStoryReaderState = {
  revision?: number
  storyId: string
  read: boolean
  collected: boolean
  collectedAt: string | null
  readRevision: number
  hasImportantUpdate: boolean
}
export type ContentStoryCoverage = {
  storyId: string
  revision: number
  title: string
  itemId: string
  sourceKey: string
  inputSeq: number
}
type Publication = {
  digest: ContentStoryDigest
  signatures: Set<string>
  topic: string | null
}

/** 独立综述只投影成功修订，读态、收藏和人工恢复均不修改官方原文。 */
export class ContentStoryPublicationStore {
  private cache?: {
    owner: string
    generation: number
    policyVersion: string
    publications: Publication[]
    coverage: ContentStoryCoverage[]
  }

  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly policy?: ContentAutomationPolicy,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS content_story_reader_state (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,read_revision INTEGER NOT NULL DEFAULT 0,
        collected INTEGER NOT NULL DEFAULT 0,collected_at TEXT,
        PRIMARY KEY(owner_id,story_id)
      );
      CREATE TABLE IF NOT EXISTS content_story_source_restores (
        owner_id TEXT NOT NULL,story_id TEXT NOT NULL,item_id TEXT NOT NULL,revision INTEGER NOT NULL,
        PRIMARY KEY(owner_id,story_id,item_id)
      );
      CREATE INDEX IF NOT EXISTS content_story_restored_item ON content_story_source_restores(owner_id,item_id);
      CREATE TABLE IF NOT EXISTS content_story_publication_generation (
        owner_id TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS content_story_reader_generation (
        owner_id TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0
      );
    `)
    // 修改计数只跟踪新引擎索引；列表重复读取无需再解析正文或扫描旧处理库。
    for (const table of [
      "content_stories",
      "content_story_revisions",
      "content_dedupe_items",
      "content_tag_items",
      "content_tag_labels",
      "content_story_source_restores",
      "content_story_reader_state",
    ]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const reference = operation === "DELETE" ? "OLD" : "NEW"
        // 读态变化只刷新轻量列表状态，不重新计算原文正文签名。
        const generationTable =
          table === "content_story_reader_state"
            ? "content_story_reader_generation"
            : "content_story_publication_generation"
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_publication_${operation.toLowerCase()}
          AFTER ${operation} ON ${table} BEGIN
            INSERT INTO ${generationTable} VALUES(${reference}.owner_id,1)
            ON CONFLICT(owner_id) DO UPDATE SET generation=generation+1;
          END;`)
      }
    }
  }

  // 独立版本只使新综述列表失效，不能连带重扫旧规则材料库。
  version(): string {
    const owner = this.ownerId()
    return JSON.stringify([
      owner,
      this.policy?.version() ?? "",
      ...["content_story_publication_generation", "content_story_reader_generation"].map((table) =>
        owner
          ? (this.db.prepare(`SELECT generation FROM ${table} WHERE owner_id=?`).get(owner)
              ?.generation ?? 0)
          : 0,
      ),
    ])
  }

  digest(id: string, revision?: number): ContentStoryDigest | null {
    const owner = this.ownerId()
    if (
      !owner ||
      !id.startsWith("cts_") ||
      (revision !== undefined && !this.validRevision(revision))
    )
      return null
    // 指定旧修订仍可阅读，后台 pending/failed 不撤销已发布内容。
    const row = this.db
      .prepare(
        `SELECT body FROM content_story_revisions WHERE owner_id=? AND story_id=?
          AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1`,
      )
      .get(owner, id, revision ?? null, revision ?? null)
    return row ? (JSON.parse(String(row.body)) as ContentStoryDigest) : null
  }

  // 旧游标保持所读修订，但当前规则撤销其范围后立即从列表退出。
  isPublishedAllowed(id: string, revision: number): boolean {
    const digest = this.digest(id, revision)
    if (!digest) return false
    if (!this.policy) return true
    const owner = this.ownerId()
    const entries = digest.sources.flatMap((source) => {
      const row = this.db
        .prepare(
          "SELECT payload FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
        )
        .get(owner!, source.sourceKey, source.id)
      return row ? [JSON.parse(String(row.payload)) as ContentDedupeItem["entry"]] : []
    })
    return (
      entries.length === digest.sources.length &&
      this.policy.allowsPublishedGroup("stories", entries)
    )
  }

  readerState(id: string, changes?: ContentStoryReaderChanges): ContentStoryReaderState | null {
    const owner = this.ownerId()
    const latest = this.digest(id)
    if (!owner || !latest) return null
    const revision = changes?.revision ?? latest.revision
    if (
      !this.validRevision(revision) ||
      (revision !== latest.revision && !this.digest(id, revision))
    )
      return null
    const row = this.db
      .prepare("SELECT * FROM content_story_reader_state WHERE owner_id=? AND story_id=?")
      .get(owner, id)
    let readRevision = Number(row?.read_revision ?? 0)
    let collected = row?.collected === 1
    let collectedAt = row?.collected_at ? String(row.collected_at) : null
    if (changes) {
      if (changes.read === true) readRevision = Math.max(readRevision, revision)
      if (changes.read === false) readRevision = Math.min(readRevision, revision - 1)
      if (changes.collected !== undefined) {
        collected = changes.collected
        collectedAt = collected ? (collectedAt ?? new Date().toISOString()) : null
      }
      this.db
        .prepare(
          `INSERT INTO content_story_reader_state VALUES(?,?,?,?,?)
            ON CONFLICT(owner_id,story_id) DO UPDATE SET read_revision=excluded.read_revision,
              collected=excluded.collected,collected_at=excluded.collected_at`,
        )
        .run(owner, id, readRevision, Number(collected), collectedAt)
    }
    return {
      storyId: id,
      revision: latest.revision,
      read: readRevision >= latest.revision,
      collected,
      collectedAt,
      readRevision,
      hasImportantUpdate: readRevision > 0 && readRevision < latest.revision,
    }
  }

  publishedItems(): GeneratedStoryItem[] {
    const owner = this.ownerId()
    if (!owner) return []
    // 列表读态批量读取轻量状态表，缓存命中时不再逐条载入综述正文。
    const states = new Map(
      this.db
        .prepare("SELECT * FROM content_story_reader_state WHERE owner_id=?")
        .all(owner)
        .map((row) => [String(row.story_id), row]),
    )
    return this.projection().publications.map(({ digest, topic }) => {
      const state = states.get(digest.id)
      const readRevision = Number(state?.read_revision ?? 0)
      return {
        kind: "story",
        origin: "generated",
        generatedFeedId: "generated:events",
        id: digest.id,
        storyId: digest.id,
        revision: digest.revision,
        substantiveRevision: digest.revision,
        title: digest.title,
        // 列表只传预览，完整正文由文章详情按修订读取。
        summary: digest.sentences
          .map((sentence) => sentence.text)
          .join("\n\n")
          .slice(0, 600),
        publishedAt: digest.updatedAt,
        updatedAt: digest.updatedAt,
        read: readRevision >= digest.revision,
        collected: state?.collected === 1,
        collectedAt: state?.collected_at ? String(state.collected_at) : null,
        hasImportantUpdate: readRevision > 0 && readRevision < digest.revision,
        materialCount: digest.sources.length,
        topics: topic ? [topic] : [],
        sourceKeys: [...new Set(digest.sources.map((source) => source.sourceKey))],
      }
    })
  }

  coverage(): ContentStoryCoverage[] {
    return this.projection().coverage.map((covered) => ({ ...covered }))
  }

  restoreSource(storyId: string, itemId: string, expectedRevision?: number): boolean {
    const owner = this.ownerId()
    // 范围缩小时列表可能展示较早的安全修订，人工恢复应针对当前展示的版本。
    const digest = this.policy
      ? (this.projection().publications.find((publication) => publication.digest.id === storyId)
          ?.digest ?? this.digest(storyId))
      : this.digest(storyId)
    if (
      !owner ||
      !digest ||
      (expectedRevision !== undefined && expectedRevision !== digest.revision) ||
      !digest.sources.some((source) => source.id === itemId)
    )
      return false
    // 同一原文在多个综述出现时，人工恢复始终优先，避免被另一综述再次隐藏。
    this.db
      .prepare(
        `INSERT INTO content_story_source_restores VALUES(?,?,?,?)
          ON CONFLICT(owner_id,story_id,item_id) DO UPDATE SET revision=excluded.revision`,
      )
      .run(owner, storyId, itemId, digest.revision)
    return true
  }

  private validRevision(revision: number) {
    return Number.isSafeInteger(revision) && revision > 0
  }

  private projection() {
    const owner = this.ownerId()
    if (!owner) return { publications: [], coverage: [] }
    const generation = Number(
      this.db
        .prepare("SELECT generation FROM content_story_publication_generation WHERE owner_id=?")
        .get(owner)?.generation ?? 0,
    )
    const policyVersion = this.policy?.version() ?? ""
    if (
      this.cache?.owner === owner &&
      this.cache.generation === generation &&
      this.cache.policyVersion === policyVersion
    )
      return this.cache
    // 同一批发布和覆盖判断共享规则快照；后台修改在下一批读取时立即校验。
    const policy = this.policy?.readingSnapshot?.() ?? this.policy
    // 发布列表按当前规则的来源身份过滤；总暂停只恢复原文，历史正文仍可阅读。
    const entryCache = new Map<string, ContentDedupeItem["entry"] | null>()
    const currentEntry = (source: { sourceKey: string; id: string }) => {
      const key = JSON.stringify([source.sourceKey, source.id])
      if (!entryCache.has(key)) {
        const row = this.db
          .prepare(
            "SELECT payload FROM content_tag_items WHERE owner_id=? AND source_key=? AND item_id=?",
          )
          .get(owner, source.sourceKey, source.id)
        entryCache.set(
          key,
          row ? (JSON.parse(String(row.payload)) as ContentDedupeItem["entry"]) : null,
        )
      }
      return entryCache.get(key) ?? null
    }
    const currentEntries = (digest: ContentStoryDigest) =>
      digest.sources.flatMap((source) => {
        const entry = currentEntry(source)
        return entry ? [entry] : []
      })
    const seenStories = new Set<string>()
    const candidates = this.db
      .prepare(
        `SELECT r.body,r.material_signatures,l.name AS topic FROM content_stories s
          JOIN content_story_revisions r ON r.owner_id=s.owner_id AND r.story_id=s.id
          ${
            this.policy
              ? ""
              : `AND r.revision=(SELECT MAX(revision) FROM content_story_revisions
            WHERE owner_id=s.owner_id AND story_id=s.id)`
          }
          LEFT JOIN content_tag_labels l ON l.owner_id=s.owner_id AND l.id=s.label_id
          WHERE s.owner_id=? ORDER BY r.revision DESC`,
      )
      .all(owner)
      .map((row): Publication => ({
        digest: JSON.parse(String(row.body)) as ContentStoryDigest,
        signatures: new Set(JSON.parse(String(row.material_signatures)) as string[]),
        topic: row.topic === null ? null : String(row.topic),
      }))
      .filter(({ digest }) => {
        if (!digest.id.startsWith("cts_") || digest.sources.length < 2) return false
        const entries = currentEntries(digest)
        return (
          !policy ||
          (entries.length === digest.sources.length &&
            policy.allowsPublishedGroup("stories", entries))
        )
      })
      // 优先复用当前范围内的最新成功修订；无须对旧安全材料重新付费。
      .filter(({ digest }) => {
        if (seenStories.has(digest.id)) return false
        seenStories.add(digest.id)
        return true
      })
      .sort(
        (left, right) =>
          right.digest.sources.length - left.digest.sources.length ||
          right.digest.updatedAt.localeCompare(left.digest.updatedAt) ||
          left.digest.id.localeCompare(right.digest.id),
      )
    const sourceKey = (source: { id: string; sourceKey: string }) =>
      JSON.stringify([source.sourceKey, source.id])
    const sourceSets: Set<string>[] = []
    // 来源完全包含的较小综述不重复刷屏；相同来源集合按发布时间及稳定 ID 决胜。
    const publications = candidates.filter(({ digest }) => {
      const sources = new Set(digest.sources.map(sourceKey))
      if (sourceSets.some((existing) => [...sources].every((key) => existing.has(key))))
        return false
      sourceSets.push(sources)
      return true
    })
    publications.sort(
      (left, right) =>
        right.digest.updatedAt.localeCompare(left.digest.updatedAt) ||
        left.digest.id.localeCompare(right.digest.id),
    )
    const materialQuery = this.db.prepare(
      `SELECT i.*,t.payload AS current_payload FROM content_dedupe_items i JOIN content_tag_items t
        ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
        WHERE i.owner_id=? AND i.source_key=? AND i.item_id=? AND t.fingerprint=i.tag_fingerprint
        AND json_extract(t.payload,'$.materialVersion') IS json_extract(i.payload,'$.materialVersion')`,
    )
    const restoredQuery = this.db.prepare(
      `SELECT 1 FROM content_story_source_restores WHERE owner_id=? AND item_id=?
        UNION ALL SELECT 1 FROM content_dedupe_items WHERE owner_id=? AND item_id=? AND restored=1 LIMIT 1`,
    )
    const materialCache = new Map<string, { seq: number; signature: string } | null>()
    const coverage: ContentStoryCoverage[] = []
    for (const { digest, signatures } of publications) {
      const entries = currentEntries(digest)
      if (policy && !policy.allowsGroup("stories", entries)) continue
      // 成功修订最多十二篇原文，逐篇按索引读取，只校验实际发布来源的完整正文。
      for (const source of digest.sources) {
        // 引用一项数据不代表替代整篇原文，部分覆盖的来源继续展示。
        if (digest.coveredSourceIds && !digest.coveredSourceIds.includes(source.id)) continue
        const key = sourceKey(source)
        if (!materialCache.has(key)) {
          const row = materialQuery.get(owner, source.sourceKey, source.id)
          let material: { seq: number; signature: string } | null = null
          if (row && !restoredQuery.get(owner, source.id, owner, source.id)) {
            const item: ContentDedupeItem = {
              seq: Number(row.seq),
              owner,
              version: String(row.version),
              entry: JSON.parse(String(row.current_payload)) as ContentDedupeItem["entry"],
              material: row.material
                ? (JSON.parse(String(row.material)) as ContentDedupeItem["material"])
                : null,
              materialStatus: String(row.material_status),
            }
            const current = contentStoryMaterials([item])[0]
            if (current) material = { seq: item.seq, signature: current.signature }
          }
          materialCache.set(key, material)
        }
        const material = materialCache.get(key)
        if (
          material &&
          signatures.has(material.signature) &&
          (!policy ||
            (currentEntry(source) && policy.canHide("stories", currentEntry(source)!, entries)))
        )
          coverage.push({
            storyId: digest.id,
            revision: digest.revision,
            title: digest.title,
            itemId: source.id,
            sourceKey: source.sourceKey,
            inputSeq: material.seq,
          })
      }
    }
    this.cache = { owner, generation, policyVersion, publications, coverage }
    return this.cache
  }
}

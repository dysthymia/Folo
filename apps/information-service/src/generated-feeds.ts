import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import { z } from "zod"

import type { ContentRoundupStore } from "./content-roundups"
import type {
  ContentStoryPublicationStore,
  ContentStoryReaderChanges,
} from "./content-story-publications"
import { readRevision } from "./processing-cache-revision"
import type { StoryStore } from "./story-store"

// 私人生成源只存在于本地阅读投影，不能作为官方 feedId 或采集来源。
export const GENERATED_EVENTS_FEED_ID = "generated:events" as const
export const generatedEventsFeed = {
  id: GENERATED_EVENTS_FEED_ID,
  origin: "generated" as const,
  title: "事件综述",
  private: true as const,
}

export const generatedFeedQuerySchema = z
  .object({
    feedId: z.literal(GENERATED_EVENTS_FEED_ID).optional(),
    mode: z.enum(["stories", "smart", "collections"]).default("stories"),
    snapshotId: z.uuid().optional(),
    cursor: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(50).default(30),
    search: z.string().trim().max(300).optional(),
    topic: z.string().trim().max(100).optional(),
    unreadOnly: z.boolean().default(false),
    collectedOnly: z.boolean().default(false),
    sortOrder: z.enum(["asc", "desc"]).optional(),
    // 普通视图按同步来源的 view 解析，List 和 Inbox 不退化为 feed 名单。
    view: z.union([z.number().int().min(0).max(5), z.literal("all")]).optional(),
    sourceKeys: z.array(z.string().min(1).max(300)).max(10000).optional(),
    category: z
      // 全局分类按名称跨视图读取；单视图分类仍保留 view 与名称的联合身份。
      .object({
        view: z.union([z.number().int().min(0).max(5), z.literal("all")]),
        name: z.string().max(200),
      })
      .strict()
      .optional(),
    since: z.iso.datetime({ offset: true }).optional(),
    until: z.iso.datetime({ offset: true }).optional(),
    refresh: z.boolean().default(false),
  })
  .strict()
  .refine(
    (query) => !query.since || !query.until || Date.parse(query.since) <= Date.parse(query.until),
    {
      message: "invalid_time_range",
    },
  )
export type GeneratedFeedQuery = z.infer<typeof generatedFeedQuerySchema>
export type GeneratedFeedScope = Omit<
  GeneratedFeedQuery,
  "snapshotId" | "cursor" | "limit" | "refresh"
>

type GeneratedItemFields = {
  id: string
  title: string
  summary: string
  publishedAt: string
  updatedAt: string
  read: boolean
  collected: boolean
  collectedAt?: string | null
  materialCount: number
  topics: string[]
  sourceKeys: string[]
}
export type GeneratedStoryItem = GeneratedItemFields & {
  kind: "story"
  origin: "generated"
  generatedFeedId: typeof GENERATED_EVENTS_FEED_ID
  storyId: string
  revision: number
  substantiveRevision: number
  hasImportantUpdate: boolean
}
export type GeneratedEntryItem = GeneratedItemFields & {
  kind: "entry"
  origin: "original"
  inputSeq: number | null
  sourceKey: string
  decisionId: string | null
  storyIds: string[]
  view?: number
  officialCollection?: true
}
export type GeneratedReaderItem = GeneratedStoryItem | GeneratedEntryItem
// 资格判断只需要冻结身份与状态回退值，不携带标题或摘要正文。
export type GeneratedReaderIdentity =
  | Pick<
      GeneratedStoryItem,
      "kind" | "id" | "storyId" | "revision" | "sourceKeys" | "read" | "collected"
    >
  | Pick<
      GeneratedEntryItem,
      "kind" | "id" | "sourceKey" | "inputSeq" | "read" | "collected" | "officialCollection"
    >

type GeneratedLiveState = { allowed: boolean; restored: boolean; read: boolean; collected: boolean }
type SnapshotHeader = { scope: GeneratedFeedScope; signature: [string, number | string | null][] }

export type GeneratedFeedCounts = {
  pending: number
  failed: number
  needsContext: number
  // 库存计数在搜索、读态、收藏与时间筛选前计算，表示当前来源范围的处理材料。
  inputs?: number
  uncovered?: number
  hidden?: number
  folded?: number
}
export type GeneratedFeedPage = {
  feed: typeof generatedEventsFeed
  snapshotId: string
  latestAvailable: boolean
  total: number
  nextCursor: string | null
  items: GeneratedReaderItem[]
  counts: GeneratedFeedCounts
}
export type GeneratedReaderProjection = {
  items: GeneratedReaderItem[]
  counts: GeneratedFeedCounts
  // 冻结候选库保留被折叠和隐藏的原文，人工恢复能立即显示而无需接纳后台新条目。
  reservoir?: GeneratedReaderItem[]
}

// 搜索与主题在服务端选材和折叠之前判定，避免隐藏了原文却没有可达的综述入口。
export function matchesGeneratedItem(item: GeneratedReaderItem, query: GeneratedFeedScope) {
  return (
    (!query.unreadOnly || !item.read) &&
    (!query.collectedOnly || item.collected) &&
    (!query.topic || item.topics.includes(query.topic)) &&
    (!query.since || Date.parse(item.publishedAt) >= Date.parse(query.since)) &&
    (!query.until || Date.parse(item.publishedAt) <= Date.parse(query.until)) &&
    (!query.search ||
      `${item.title}\n${item.summary}`
        .toLocaleLowerCase()
        .includes(query.search.toLocaleLowerCase()))
  )
}

// 快照固定列表成员、排序和正文版本；读态与收藏仍实时读取，不会回写原文读态。
export class GeneratedFeedStore {
  private liveCache?: {
    owner: string
    snapshotId: string
    version: string
    members: Array<{
      identity: GeneratedReaderIdentity
      visible: boolean
      read: boolean
      collected: boolean
    }>
    total: number
  }

  constructor(
    private readonly db: DatabaseSync,
    private readonly ownerId: () => string | null,
    private readonly stories: StoryStore,
    private readonly project: (query: GeneratedFeedScope) => GeneratedReaderProjection,
    private readonly liveStates: (items: GeneratedReaderIdentity[]) => GeneratedLiveState[],
    private readonly publications?: ContentStoryPublicationStore,
    private readonly roundups?: ContentRoundupStore,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS generated_reader_snapshots (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS generated_reader_snapshot_owner
      ON generated_reader_snapshots(owner_id,scope_key,created_at DESC);
    CREATE TABLE IF NOT EXISTS generated_reader_snapshot_members (
      snapshot_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      identity TEXT NOT NULL,
      body TEXT NOT NULL,
      captured INTEGER NOT NULL,
      PRIMARY KEY(snapshot_id,ordinal)
    );
    CREATE TABLE IF NOT EXISTS generated_reader_snapshot_headers (
      snapshot_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      accessed_at TEXT NOT NULL,
      normalized_version INTEGER NOT NULL
    );`)
  }

  page(query: GeneratedFeedQuery): GeneratedFeedPage {
    const ownerId = this.requireOwner()
    const { snapshotId, cursor, limit, refresh, sortOrder, ...rawScope } = query
    const scope = {
      ...rawScope,
      // 倒序沿用旧快照指纹，只有正序单独建立成员顺序和游标。
      ...(sortOrder === "asc" ? { sortOrder } : {}),
      sourceKeys: rawScope.sourceKeys ? [...new Set(rawScope.sourceKeys)].sort() : undefined,
    }
    const legacyScopeKey = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
    // 新入口首次建立包含新综述的快照；显式旧游标仍可继续阅读原先冻结的成员。
    const scopeKey = this.publications
      ? `content-publications-v1:${legacyScopeKey}`
      : legacyScopeKey
    const decoded = cursor ? this.decodeCursor(cursor) : null
    if (snapshotId && decoded && decoded.snapshotId !== snapshotId)
      throw new Error("invalid_generated_cursor")
    const requestedId = decoded?.snapshotId ?? snapshotId
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    let row = requestedId
      ? this.db
          .prepare(
            "SELECT s.id,s.scope_key FROM generated_reader_snapshots s LEFT JOIN generated_reader_snapshot_headers h ON h.snapshot_id=s.id WHERE s.id=? AND s.owner_id=? AND COALESCE(h.accessed_at,s.created_at)>=?",
          )
          .get(requestedId, ownerId, cutoff)
      : refresh
        ? undefined
        : this.db
            .prepare(
              "SELECT s.id,s.scope_key FROM generated_reader_snapshots s LEFT JOIN generated_reader_snapshot_headers h ON h.snapshot_id=s.id WHERE s.owner_id=? AND s.scope_key=? AND COALESCE(h.accessed_at,s.created_at)>=? ORDER BY s.created_at DESC,s.rowid DESC LIMIT 1",
            )
            .get(ownerId, scopeKey, cutoff)
    if (requestedId && !row) throw new Error("generated_snapshot_not_found")
    if (
      row &&
      String(row.scope_key) !== scopeKey &&
      !(requestedId && String(row.scope_key) === legacyScopeKey)
    )
      throw new Error("invalid_generated_cursor")
    let current: GeneratedReaderProjection | undefined
    if (!row) {
      const id = randomUUID()
      current = this.project(scope)
      this.saveSnapshot(id, ownerId, scopeKey, scope, current)
      row = { id, scope_key: scopeKey }
      this.prune(ownerId, cutoff)
    }
    const id = String(row.id)
    this.migrateSnapshot(id)
    // 访问时间最多每小时写一次，既保护活跃游标又避免每页使数据库缓存失效。
    this.db
      .prepare(
        "UPDATE generated_reader_snapshot_headers SET accessed_at=? WHERE snapshot_id=? AND accessed_at<?",
      )
      .run(new Date().toISOString(), id, new Date(Date.now() - 60 * 60 * 1000).toISOString())
    const header = JSON.parse(
      String(
        this.db
          .prepare("SELECT body FROM generated_reader_snapshot_headers WHERE snapshot_id=?")
          .get(id)!.body,
      ),
    ) as SnapshotHeader
    current ??= this.project(header.scope)
    const { members, total } = this.liveMembers(ownerId, id)
    let offset = decoded?.offset ?? 0
    if (offset > members.length) throw new Error("invalid_generated_cursor")
    const ordinals: number[] = []
    while (offset < members.length && ordinals.length < limit) {
      if (members[offset]!.visible) ordinals.push(offset)
      offset++
    }
    const readBody = this.db.prepare(
      "SELECT body FROM generated_reader_snapshot_members WHERE snapshot_id=? AND ordinal=?",
    )
    const items = ordinals.map((ordinal) => {
      const item = JSON.parse(String(readBody.get(id, ordinal)!.body)) as GeneratedReaderItem
      const live = members[ordinal]!
      return item.kind === "story"
        ? this.withReaderState(item, ownerId, live.read)
        : { ...item, read: live.read, collected: live.collected }
    })
    return {
      feed: generatedEventsFeed,
      snapshotId: id,
      latestAvailable:
        JSON.stringify(this.signature(current.items)) !== JSON.stringify(header.signature),
      total,
      nextCursor: offset < members.length ? this.cursor(id, offset) : null,
      items,
      counts: current.counts,
    }
  }

  // 两种本地发布共用阅读接口，读态分别保存在各自的库存中。
  private publicationReaderState(storyId: string, changes?: ContentStoryReaderChanges) {
    if (storyId.startsWith("ctr_")) return this.roundups?.readerState(storyId, changes) ?? null
    if (storyId.startsWith("cts_")) return this.publications?.readerState(storyId, changes) ?? null
    return undefined
  }

  readerState(storyId: string, changes?: ContentStoryReaderChanges) {
    const ownerId = this.requireOwner()
    const publication = this.publicationReaderState(storyId, changes)
    if (publication === null) throw new Error("invalid_target")
    if (publication) return { ...publication, link: null }
    if (changes?.read === true) this.stories.markRead(storyId, ownerId, changes.revision)
    else if (changes?.read === false) this.stories.markUnread(storyId, ownerId)
    if (changes?.collected !== undefined)
      this.stories.setCollected(storyId, ownerId, changes.collected)
    const state = this.stories.readStatus(storyId, ownerId)
    return {
      storyId,
      read: !state.unread,
      collected: this.stories.isCollected(storyId, ownerId),
      hasImportantUpdate: state.unread && state.readSubstantiveRevision > 0,
      link: this.stories.resolveLink(storyId),
    }
  }

  // 深链通过同一范围与冻结快照定位，不能按首批结果猜测，也不能绕过账号资格。
  locate(query: GeneratedFeedQuery, target: { entryId?: string; storyId?: string }) {
    const page = this.page(query)
    const ownerId = this.requireOwner()
    const { members } = this.liveMembers(ownerId, page.snapshotId)
    let visibleCount = 0
    let pageOffset = 0
    let previousPageOffset = 0
    for (let index = 0; index < members.length; index++) {
      const { identity: item, visible } = members[index]!
      if (!visible) continue
      if (visibleCount > 0 && visibleCount % query.limit === 0) {
        previousPageOffset = pageOffset
        pageOffset = index
      }
      const matches =
        item.kind === "entry" ? item.id === target.entryId : item.storyId === target.storyId
      if (matches)
        return {
          snapshotId: page.snapshotId,
          cursor: pageOffset ? this.cursor(page.snapshotId, pageOffset) : null,
          previousCursor: previousPageOffset
            ? this.cursor(page.snapshotId, previousPageOffset)
            : null,
        }
      visibleCount++
    }
    return null
  }

  // 保存逐行正文与小身份投影；会员顺序和捕获时可见集合保持冻结。
  private saveSnapshot(
    id: string,
    owner: string,
    scopeKey: string,
    scope: GeneratedFeedScope,
    projection: GeneratedReaderProjection,
  ) {
    const captured = new Set(projection.items.map((item) => this.itemKey(item)))
    this.db.exec("SAVEPOINT generated_snapshot_write")
    try {
      const now = new Date().toISOString()
      // 原始表保留完整旧格式，供旧版本回滚后直接读取和继续写入。
      this.db
        .prepare("INSERT INTO generated_reader_snapshots VALUES(?,?,?,?,?)")
        .run(id, owner, scopeKey, JSON.stringify({ scope, projection }), now)
      this.db
        .prepare("INSERT INTO generated_reader_snapshot_headers VALUES(?,?,?,1)")
        .run(id, JSON.stringify({ scope, signature: this.signature(projection.items) }), now)
      const insert = this.db.prepare(
        "INSERT INTO generated_reader_snapshot_members VALUES(?,?,?,?,?)",
      )
      for (const [ordinal, item] of (projection.reservoir ?? projection.items).entries()) {
        const identity =
          item.kind === "story"
            ? {
                kind: item.kind,
                id: item.id,
                storyId: item.storyId,
                revision: item.revision,
                sourceKeys: item.sourceKeys,
                read: item.read,
                collected: item.collected,
              }
            : {
                kind: item.kind,
                id: item.id,
                sourceKey: item.sourceKey,
                inputSeq: item.inputSeq,
                read: item.read,
                collected: item.collected,
                officialCollection: item.officialCollection,
              }
        insert.run(
          id,
          ordinal,
          JSON.stringify(identity),
          JSON.stringify(item),
          Number(captured.has(this.itemKey(item))),
        )
      }
      this.db.exec("RELEASE generated_snapshot_write")
    } catch (error) {
      this.db.exec("ROLLBACK TO generated_snapshot_write; RELEASE generated_snapshot_write")
      throw error
    }
  }

  // 旧快照在 SQLite 内拆分，不把大 JSON 送入 Node，也不改动旧格式正文。
  private migrateSnapshot(id: string) {
    const header = this.db
      .prepare(
        "SELECT normalized_version FROM generated_reader_snapshot_headers WHERE snapshot_id=?",
      )
      .get(id)
    if (header?.normalized_version === 1) return
    this.db.exec("SAVEPOINT generated_snapshot_migrate")
    try {
      // 先索引捕获集合，避免对每个候选重复展开完整旧数组。
      this.db.exec(
        "CREATE TEMP TABLE IF NOT EXISTS generated_snapshot_captured (item_key TEXT PRIMARY KEY); DELETE FROM generated_snapshot_captured",
      )
      this.db
        .prepare(
          `INSERT OR IGNORE INTO generated_snapshot_captured
        SELECT CASE WHEN json_extract(v.value,'$.kind')='story'
          THEN 'story:' || json_extract(v.value,'$.storyId')
          ELSE 'entry:' || json_extract(v.value,'$.sourceKey') || ':' || json_extract(v.value,'$.id') END
        FROM generated_reader_snapshots s, json_each(s.body,'$.projection.items') v WHERE s.id=?`,
        )
        .run(id)
      this.db
        .prepare(
          `INSERT INTO generated_reader_snapshot_members(snapshot_id,ordinal,identity,body,captured)
        SELECT s.id, CAST(m.key AS INTEGER),
          json_object('kind',json_extract(m.value,'$.kind'),'id',json_extract(m.value,'$.id'),
            'storyId',json_extract(m.value,'$.storyId'),'revision',json_extract(m.value,'$.revision'),
            'sourceKeys',json_extract(m.value,'$.sourceKeys'),'sourceKey',json_extract(m.value,'$.sourceKey'),
            'inputSeq',json_extract(m.value,'$.inputSeq'),
            'read',json(CASE WHEN json_extract(m.value,'$.read') THEN 'true' ELSE 'false' END),
            'collected',json(CASE WHEN json_extract(m.value,'$.collected') THEN 'true' ELSE 'false' END),
            'officialCollection',json(CASE WHEN json_extract(m.value,'$.officialCollection') THEN 'true' ELSE 'false' END)),
          m.value, EXISTS(SELECT 1 FROM generated_snapshot_captured c WHERE c.item_key =
            CASE WHEN json_extract(m.value,'$.kind')='story'
              THEN 'story:' || json_extract(m.value,'$.storyId')
              ELSE 'entry:' || json_extract(m.value,'$.sourceKey') || ':' || json_extract(m.value,'$.id') END)
        FROM generated_reader_snapshots s, json_each(s.body,CASE WHEN json_type(s.body,'$.projection.reservoir')='array' THEN '$.projection.reservoir' ELSE '$.projection.items' END) m WHERE s.id=?`,
        )
        .run(id)
      this.db
        .prepare(
          `INSERT INTO generated_reader_snapshot_headers(snapshot_id,body,accessed_at,normalized_version) SELECT id,json_object('scope',json_extract(body,'$.scope'), 'signature',json(
        (SELECT json_group_array(json_array(CASE WHEN json_extract(v.value,'$.kind')='story'
          THEN 'story:' || json_extract(v.value,'$.storyId') ELSE 'entry:' || json_extract(v.value,'$.sourceKey') || ':' || json_extract(v.value,'$.id') END,
          CASE WHEN json_extract(v.value,'$.kind')='story' THEN json_extract(v.value,'$.revision') ELSE json_extract(v.value,'$.decisionId') END))
          FROM json_each(body,'$.projection.items') v))), ?, 1 FROM generated_reader_snapshots WHERE id=?`,
        )
        .run(new Date().toISOString(), id)
      this.db.exec("RELEASE generated_snapshot_migrate")
    } catch (error) {
      this.db.exec("ROLLBACK TO generated_snapshot_migrate; RELEASE generated_snapshot_migrate")
      throw error
    }
  }

  private members(id: string) {
    return this.db
      .prepare(
        "SELECT identity,captured FROM generated_reader_snapshot_members WHERE snapshot_id=? ORDER BY ordinal",
      )
      .all(id)
      .map((row) => ({
        identity: JSON.parse(String(row.identity)) as GeneratedReaderIdentity,
        captured: row.captured === 1,
      }))
  }

  // 快照成员、可见数和读态共用一个版本。连续翻页、轮询和定位只点读当前页正文。
  private liveMembers(owner: string, snapshotId: string) {
    const version = JSON.stringify([
      readRevision(this.db, owner),
      this.publications?.version(),
      this.roundups?.version(),
    ])
    if (
      this.liveCache?.owner === owner &&
      this.liveCache.snapshotId === snapshotId &&
      this.liveCache.version === version
    )
      return this.liveCache
    let total = 0
    const snapshot = this.members(snapshotId)
    const states = this.liveStates(snapshot.map(({ identity }) => identity))
    const members = snapshot.map(({ identity, captured }, index) => {
      const state = states[index]!
      const visible = state.allowed && (captured || state.restored)
      if (visible) total++
      return { identity, visible, read: state.read, collected: state.collected }
    })
    this.liveCache = { owner, snapshotId, version, members, total }
    return this.liveCache
  }

  // 最多保留每账号最近访问的 128 份和 30 天；超限时最旧活跃游标也会明确过期。
  private prune(owner: string, cutoff: string) {
    this.db.exec("SAVEPOINT generated_snapshot_prune")
    try {
      // 先冻结待清理 ID，再一起删除成员、头与原快照，避免中途丢失访问时间。
      const expired = this.db
        .prepare(
          `SELECT s.id FROM generated_reader_snapshots s
        LEFT JOIN generated_reader_snapshot_headers h ON h.snapshot_id=s.id
        WHERE s.owner_id=? AND (COALESCE(h.accessed_at,s.created_at)<? OR s.id NOT IN (
          SELECT recent.id FROM generated_reader_snapshots recent
          LEFT JOIN generated_reader_snapshot_headers rh ON rh.snapshot_id=recent.id
          WHERE recent.owner_id=? AND COALESCE(rh.accessed_at,recent.created_at)>=?
          ORDER BY COALESCE(rh.accessed_at,recent.created_at) DESC,recent.rowid DESC LIMIT 128))`,
        )
        .all(owner, cutoff, owner, cutoff)
        .map((row) => String(row.id))
      if (expired.length) {
        const ids = JSON.stringify(expired)
        this.db
          .prepare(
            "DELETE FROM generated_reader_snapshot_members WHERE snapshot_id IN (SELECT value FROM json_each(?))",
          )
          .run(ids)
        this.db
          .prepare(
            "DELETE FROM generated_reader_snapshot_headers WHERE snapshot_id IN (SELECT value FROM json_each(?))",
          )
          .run(ids)
        this.db
          .prepare(
            "DELETE FROM generated_reader_snapshots WHERE id IN (SELECT value FROM json_each(?))",
          )
          .run(ids)
      }
      this.db.exec("RELEASE generated_snapshot_prune")
    } catch (error) {
      this.db.exec("ROLLBACK TO generated_snapshot_prune; RELEASE generated_snapshot_prune")
      throw error
    }
  }

  private signature(items: GeneratedReaderItem[]): [string, number | string | null][] {
    return items.map((item) => [
      this.itemKey(item),
      item.kind === "story" ? item.revision : item.decisionId,
    ])
  }

  private cursor(snapshotId: string, offset: number) {
    return Buffer.from(JSON.stringify({ snapshotId, offset })).toString("base64url")
  }

  private withReaderState(
    item: GeneratedStoryItem,
    ownerId: string,
    readAtRevision: boolean,
  ): GeneratedStoryItem {
    const state = this.publicationReaderState(item.storyId)
    if (state !== undefined) {
      return {
        ...item,
        read: readAtRevision,
        collected: state?.collected ?? false,
        collectedAt: state?.collectedAt ?? null,
        hasImportantUpdate: state?.hasImportantUpdate ?? false,
      }
    }
    const status = this.stories.readStatus(item.storyId, ownerId)
    const read = status.readSubstantiveRevision >= item.substantiveRevision
    return {
      ...item,
      read,
      collected: this.stories.isCollected(item.storyId, ownerId),
      hasImportantUpdate: status.unread && status.readSubstantiveRevision > 0,
    }
  }

  private itemKey(item: GeneratedReaderIdentity) {
    return item.kind === "story" ? `story:${item.storyId}` : `entry:${item.sourceKey}:${item.id}`
  }

  private decodeCursor(cursor: string) {
    try {
      return z
        .object({ snapshotId: z.uuid(), offset: z.number().int().nonnegative() })
        .strict()
        .parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")))
    } catch {
      throw new Error("invalid_generated_cursor")
    }
  }

  private requireOwner() {
    const ownerId = this.ownerId()
    if (!ownerId) throw new Error("owner_required")
    return ownerId
  }
}

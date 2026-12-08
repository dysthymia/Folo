import type { DatabaseSync } from "node:sqlite"

import type { FoloReader, Source, SourceEntry } from "./folo"
import { FoloReadError } from "./folo"
import { sqliteBusyCode } from "./sqlite-write"
import type { Store } from "./store"

export type SourceCoverage =
  "pending" | "end" | "history_boundary" | "budget" | "timestamp_boundary" | "failed"

export type SourceSyncState = {
  sourceKey: string
  cursor: string | null
  historySince: string
  lastSuccessAt: string | null
  coverage: SourceCoverage
  coverageBoundary: string | null
  failure: string | null
  pending: boolean
  updatedAt: string
}

export type SourceSyncContext = {
  sourceId: string | null
  contextId: string
  view: number | null
  categoryRef: { view: number; name: string } | null
  listMembership: Record<string, boolean | null>
  metadata: { sourceSyncedAt: string | null; listMembershipVersion: number }
}

export type SourceSyncResult = {
  sourceKey: string
  pages: number
  entries: number
  coverage: SourceCoverage
  failure: string | null
}

export class SourceSyncError extends Error {
  constructor(public readonly code: "invalid_input" | "aborted") {
    super(code)
    this.name = "SourceSyncError"
  }
}

export type ListMembershipSnapshot = {
  listKey: string
  ownerId: string | null
  feedIds: string[]
  complete: boolean
  status: "complete" | "unknown"
  revision: number
  syncedAt: string | null
}

function iso(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new SourceSyncError("invalid_input")
  return new Date(value).toISOString()
}

function keys(value: readonly string[]): string[] {
  const unique = [...new Set(value)]
  if (
    !unique.length ||
    unique.some((key) => !/^(?:feed|list|inbox)\/[^/\s]+$/u.test(key) || key.length > 300)
  )
    throw new SourceSyncError("invalid_input")
  return unique
}

function sourceFromRow(row: Record<string, unknown>): Source {
  return JSON.parse(String(row.body)) as Source
}

// 来源同步状态与正文同库时，调用方可把 savePage 放进 Store.transaction，保证正文和游标原子推进。
export class SourceSyncStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly virtualSources: () => Source[] = () => [],
    private readonly owner: () => string | null = () => null,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS source_sync_inventory (
        id INTEGER PRIMARY KEY CHECK(id=1), synced_at TEXT NOT NULL,
        snapshot TEXT NOT NULL, failure TEXT
      );
      CREATE TABLE IF NOT EXISTS source_sync_states (
        source_key TEXT PRIMARY KEY, cursor TEXT, history_since TEXT NOT NULL,
        last_success_at TEXT, coverage TEXT NOT NULL, coverage_boundary TEXT,
        failure TEXT, pending INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_sync_sources (
        source_key TEXT PRIMARY KEY, body TEXT NOT NULL, active INTEGER NOT NULL,
        synced_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_sync_list_memberships (
        list_key TEXT PRIMARY KEY, feed_ids TEXT NOT NULL, complete INTEGER NOT NULL,
        status TEXT NOT NULL, revision INTEGER NOT NULL, synced_at TEXT, error TEXT,
        owner_id TEXT
      );
      CREATE TABLE IF NOT EXISTS source_sync_checkpoints (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, history_since TEXT NOT NULL,
        scan_since TEXT NOT NULL, covered_since TEXT, full_success_at TEXT,
        PRIMARY KEY(owner_id, source_key)
      );
    `)
    const membershipColumns = db
      .prepare("PRAGMA table_info(source_sync_list_memberships)")
      .all()
      .map((row) => String(row.name))
    // 旧库增量增加可选 owner_id，不重建或清空已有 List 成员快照。
    if (!membershipColumns.includes("owner_id"))
      db.exec("ALTER TABLE source_sync_list_memberships ADD COLUMN owner_id TEXT")
  }

  inventoryStatus(): {
    syncedAt: string
    snapshot: "fresh" | "previous"
    failure: string | null
  } | null {
    const row = this.db.prepare("SELECT * FROM source_sync_inventory WHERE id=1").get()
    return row
      ? {
          syncedAt: String(row.synced_at),
          snapshot: String(row.snapshot) as "fresh" | "previous",
          failure: row.failure === null ? null : String(row.failure),
        }
      : null
  }

  recordInventory(syncedAt: string, snapshot: "fresh" | "previous", failure: string | null) {
    // 零匹配没有运行报告时，仍保存刷新失败与旧快照来源供对账查看。
    this.db
      .prepare("INSERT OR REPLACE INTO source_sync_inventory VALUES(1,?,?,?)")
      .run(syncedAt, snapshot, failure)
  }

  replaceSources(sources: Source[], syncedAt: string) {
    this.db.exec("UPDATE source_sync_sources SET active=0")
    const insert = this.db.prepare("INSERT OR REPLACE INTO source_sync_sources VALUES(?,?,1,?)")
    for (const source of sources) insert.run(source.key, JSON.stringify(source), syncedAt)
  }

  source(sourceKey: string): Source | null {
    const virtual = this.virtualSources().find((source) => source.key === sourceKey)
    if (virtual) return { ...virtual, platform: "X" }
    const row = this.db
      .prepare("SELECT body FROM source_sync_sources WHERE source_key=? AND active=1")
      .get(sourceKey)
    return row ? sourceFromRow(row) : null
  }

  begin(
    sourceKey: string,
    historySince: string,
    now: string,
    refreshHead = false,
    incremental = false,
  ): SourceSyncState {
    const previous = this.state(sourceKey)
    // 新计划先取最新一页；同一计划的分批续采才沿用游标，避免积压期间漏掉新内容。
    if (!refreshHead && previous?.pending && previous.historySince === historySince) return previous
    const checkpoint = this.checkpoint(sourceKey)
    // 兼容已完整采集的旧版本状态，不把未完成的旧游标误认成历史覆盖证明。
    const legacyCovered = previous && ["end", "history_boundary"].includes(previous.coverage)
    const coveredSince = checkpoint?.coveredSince ?? (legacyCovered ? previous.historySince : null)
    const fullSuccessAt =
      checkpoint?.fullSuccessAt ?? (legacyCovered ? previous.lastSuccessAt : null)
    const scanSince = incremental
      ? new Date(
          Math.max(
            Date.parse(historySince),
            Math.min(Date.parse(now), Date.parse(previous?.lastSuccessAt ?? now)) -
              24 * 60 * 60_000,
          ),
        ).toISOString()
      : historySince
    // 日常只刷新水位附近并留24小时重叠；尚未覆盖的历史与每日复核由独立补历史批次完成。
    this.writeCheckpoint(sourceKey, historySince, scanSince, coveredSince, fullSuccessAt)
    const state: SourceSyncState = {
      sourceKey,
      cursor: null,
      historySince,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      coverage: "pending",
      coverageBoundary: null,
      failure: null,
      pending: true,
      updatedAt: now,
    }
    this.writeState(state)
    return state
  }

  savePage(input: {
    sourceKey: string
    cursor: string | null
    historySince: string
    coverage: SourceCoverage
    coverageBoundary?: string | null
    pending: boolean
    now: string
  }) {
    const previous = this.state(input.sourceKey)
    const checkpoint = this.checkpoint(input.sourceKey)
    const scanSince =
      checkpoint?.historySince === input.historySince ? checkpoint.scanSince : input.historySince
    if (["end", "history_boundary"].includes(input.coverage)) {
      const coveredSince =
        checkpoint?.coveredSince && Date.parse(checkpoint.coveredSince) < Date.parse(scanSince)
          ? checkpoint.coveredSince
          : scanSince
      this.writeCheckpoint(
        input.sourceKey,
        input.historySince,
        scanSince,
        coveredSince,
        Date.parse(scanSince) <= Date.parse(input.historySince)
          ? input.now
          : (checkpoint?.fullSuccessAt ?? null),
      )
    }
    this.writeState({
      sourceKey: input.sourceKey,
      cursor: input.cursor,
      historySince: input.historySince,
      lastSuccessAt:
        input.coverage === "end" || input.coverage === "history_boundary"
          ? input.now
          : (previous?.lastSuccessAt ?? null),
      coverage: input.coverage,
      coverageBoundary: input.coverageBoundary ?? null,
      failure: null,
      pending: input.pending,
      updatedAt: input.now,
    })
  }

  fail(sourceKey: string, historySince: string, now: string, failure: string) {
    const previous = this.state(sourceKey)
    this.writeState({
      sourceKey,
      cursor: previous?.cursor ?? null,
      historySince,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      coverage: "failed",
      coverageBoundary: previous?.coverageBoundary ?? null,
      failure,
      pending: true,
      updatedAt: now,
    })
  }

  budget(sourceKey: string, historySince: string, now: string) {
    const previous = this.state(sourceKey)
    this.writeState({
      sourceKey,
      cursor: previous?.cursor ?? null,
      historySince,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      coverage: "budget",
      coverageBoundary: previous?.coverageBoundary ?? null,
      failure: null,
      pending: true,
      updatedAt: now,
    })
  }

  state(sourceKey: string): SourceSyncState | null {
    const row = this.db
      .prepare("SELECT * FROM source_sync_states WHERE source_key=?")
      .get(sourceKey)
    return row ? this.stateFromRow(row) : null
  }

  scanSince(sourceKey: string): string | null {
    const checkpoint = this.checkpoint(sourceKey)
    return checkpoint && checkpoint.historySince === this.state(sourceKey)?.historySince
      ? checkpoint.scanSince
      : null
  }

  needsHistory(sourceKey: string, historySince: string, now: string): boolean {
    const state = this.state(sourceKey)
    if (!state || state.pending || state.failure) return false
    const checkpoint = this.checkpoint(sourceKey)
    const covered = checkpoint?.coveredSince ?? state.historySince
    const fullAt = checkpoint?.fullSuccessAt ?? (checkpoint ? null : state.lastSuccessAt)
    return (
      Date.parse(covered) > Date.parse(historySince) ||
      !fullAt ||
      Date.parse(now) - Date.parse(fullAt) >= 24 * 60 * 60_000
    )
  }

  private checkpoint(sourceKey: string) {
    const row = this.db
      .prepare("SELECT * FROM source_sync_checkpoints WHERE owner_id=? AND source_key=?")
      .get(this.owner() ?? "", sourceKey)
    return row
      ? {
          historySince: String(row.history_since),
          scanSince: String(row.scan_since),
          coveredSince: row.covered_since === null ? null : String(row.covered_since),
          fullSuccessAt: row.full_success_at === null ? null : String(row.full_success_at),
        }
      : null
  }

  private writeCheckpoint(
    sourceKey: string,
    historySince: string,
    scanSince: string,
    coveredSince: string | null,
    fullSuccessAt: string | null,
  ) {
    this.db
      .prepare("INSERT OR REPLACE INTO source_sync_checkpoints VALUES(?,?,?,?,?,?)")
      .run(this.owner() ?? "", sourceKey, historySince, scanSince, coveredSince, fullSuccessAt)
  }

  listMemberships(): ListMembershipSnapshot[] {
    return this.db
      .prepare("SELECT * FROM source_sync_list_memberships ORDER BY list_key")
      .all()
      .map((row) => ({ listKey: String(row.list_key), ...this.membershipFromRow(row) }))
  }

  contextFor(
    sourceKey: string,
    entry: SourceEntry | Pick<SourceEntry, "feedId" | "feedKind">,
  ): SourceSyncContext {
    const source = this.source(sourceKey)
    const actualFeedId = entry.feedId ?? (source?.kind === "feed" ? source.id : null)
    const memberships = this.listMemberships()
    const listMembership: Record<string, boolean | null> = {}
    let listMembershipVersion = 0
    for (const membership of memberships) {
      listMembershipVersion = Math.max(listMembershipVersion, membership.revision)
      // 规则条件保存的是官方 list ID，不是服务内部的 `list/<id>` 来源键。
      listMembership[listId(membership.listKey)] =
        membership.status === "complete" && membership.complete && actualFeedId !== null
          ? membership.feedIds.includes(actualFeedId)
          : null
    }
    return {
      sourceId: entry.feedId
        ? `${entry.feedKind ?? "feed"}/${entry.feedId}`
        : source?.kind === "list"
          ? null
          : sourceKey,
      contextId: sourceKey,
      view: source?.view ?? null,
      categoryRef:
        source?.category === null || source?.category === undefined
          ? null
          : { view: source.view, name: source.category },
      listMembership,
      metadata: {
        sourceSyncedAt: source ? this.sourceSyncedAt(sourceKey) : null,
        listMembershipVersion,
      },
    }
  }

  saveListMembership(
    listKey: string,
    result: { feedIds: string[]; complete: boolean; ownerId?: string | null },
    now: string,
  ) {
    const previous = this.membership(listKey)
    const feedIds = [...new Set(result.feedIds)].sort()
    const changed =
      !previous ||
      previous.complete !== result.complete ||
      previous.status !== "complete" ||
      previous.ownerId !== (result.ownerId ?? null) ||
      JSON.stringify(previous.feedIds) !== JSON.stringify(feedIds)
    this.db
      .prepare(
        `INSERT OR REPLACE INTO source_sync_list_memberships
         (list_key,feed_ids,complete,status,revision,synced_at,error,owner_id)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        listKey,
        JSON.stringify(feedIds),
        Number(result.complete),
        "complete",
        (previous?.revision ?? 0) + Number(changed),
        now,
        null,
        result.ownerId ?? null,
      )
  }

  unknownListMembership(listKey: string, now: string, error: string) {
    const previous = this.membership(listKey)
    const changed = !previous || previous.status !== "unknown"
    this.db
      .prepare(
        `INSERT OR REPLACE INTO source_sync_list_memberships
         (list_key,feed_ids,complete,status,revision,synced_at,error,owner_id)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        listKey,
        JSON.stringify(previous?.feedIds ?? []),
        Number(previous?.complete ?? false),
        "unknown",
        (previous?.revision ?? 0) + Number(changed),
        previous?.syncedAt ?? null,
        error,
        previous?.ownerId ?? null,
      )
  }

  private writeState(state: SourceSyncState) {
    this.db
      .prepare("INSERT OR REPLACE INTO source_sync_states VALUES(?,?,?,?,?,?,?,?,?)")
      .run(
        state.sourceKey,
        state.cursor,
        state.historySince,
        state.lastSuccessAt,
        state.coverage,
        state.coverageBoundary,
        state.failure,
        Number(state.pending),
        state.updatedAt,
      )
  }

  private sourceSyncedAt(sourceKey: string): string | null {
    const row = this.db
      .prepare("SELECT synced_at FROM source_sync_sources WHERE source_key=? AND active=1")
      .get(sourceKey)
    return row ? String(row.synced_at) : null
  }

  private membership(listKey: string): Omit<ListMembershipSnapshot, "listKey"> | null {
    const row = this.db
      .prepare("SELECT * FROM source_sync_list_memberships WHERE list_key=?")
      .get(listKey)
    return row ? this.membershipFromRow(row) : null
  }

  private membershipFromRow(row: Record<string, unknown>): Omit<ListMembershipSnapshot, "listKey"> {
    return {
      ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
      feedIds: JSON.parse(String(row.feed_ids)) as string[],
      complete: Boolean(row.complete),
      status: String(row.status) as "complete" | "unknown",
      revision: Number(row.revision),
      syncedAt: row.synced_at === null ? null : String(row.synced_at),
    }
  }

  private stateFromRow(row: Record<string, unknown>): SourceSyncState {
    return {
      sourceKey: String(row.source_key),
      cursor: row.cursor === null ? null : String(row.cursor),
      historySince: String(row.history_since),
      lastSuccessAt: row.last_success_at === null ? null : String(row.last_success_at),
      coverage: String(row.coverage) as SourceCoverage,
      coverageBoundary: row.coverage_boundary === null ? null : String(row.coverage_boundary),
      failure: row.failure === null ? null : String(row.failure),
      pending: Boolean(row.pending),
      updatedAt: String(row.updated_at),
    }
  }
}

function listId(listKey: string): string {
  return listKey.startsWith("list/") ? listKey.slice("list/".length) : listKey
}

export type SourceInventoryRefresh = {
  sources: Source[]
  reader: FoloReader | null
  syncedAt: string
  failure: string | null
  snapshot: "fresh" | "previous"
  // 同一采集片段共用成员快照，续页不重复请求相同 List。
  membershipKeys?: Set<string>
}

// 先刷新订阅清单，再解析规则与冻结范围；失败保留旧快照并明确记录来源。
export async function refreshSourceSnapshot(
  store: Store,
  getReader: () => Promise<FoloReader>,
  signal?: AbortSignal,
): Promise<SourceInventoryRefresh> {
  signal?.throwIfAborted()
  const syncedAt = new Date().toISOString()
  let reader: FoloReader
  let sources: Source[]
  try {
    reader = await getReader()
    const session = await reader.session()
    if (session.ownerId !== store.ownerId) throw new SourceSyncError("invalid_input")
    sources = await reader.sources()
  } catch (error) {
    if (sqliteBusyCode(error)) throw error
    signal?.throwIfAborted()
    await store.waitForWrite(() => {
      signal?.throwIfAborted()
      store.sourceSync.recordInventory(syncedAt, "previous", syncFailure(error))
    })
    return {
      sources: store.sources(),
      reader: null,
      syncedAt,
      failure: syncFailure(error),
      snapshot: "previous",
    }
  }
  // 官方读取成功后只等本地提交。SQLite 忙不能把这次刷新记成上游失败。
  await store.waitForWrite(() => {
    signal?.throwIfAborted()
    store.replaceSources(sources, syncedAt)
  })
  return { sources, reader, syncedAt, failure: null, snapshot: "fresh" }
}

export async function acquireSources(
  input: {
    store: Store
    reader: () => Promise<FoloReader>
    state: SourceSyncStore
    sourceKeys: string[]
    inventory?: SourceInventoryRefresh
    membershipListKeys?: string[]
    historySince: string
    pageBudget?: number
    pageSize?: number
    refreshHeadSourceKeys?: readonly string[]
    incremental?: boolean
  },
  signal?: AbortSignal,
): Promise<SourceSyncResult[]> {
  const sourceKeys = keys(input.sourceKeys)
  const membershipListKeys = [...new Set(input.membershipListKeys ?? [])]
  if (membershipListKeys.some((key) => !/^list\/[^/\s]+$/u.test(key) || key.length > 300))
    throw new SourceSyncError("invalid_input")
  const historySince = iso(input.historySince)
  const pageBudget = input.pageBudget ?? 20
  const pageSize = input.pageSize ?? 100
  if (
    !Number.isInteger(pageBudget) ||
    pageBudget < 1 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100
  )
    throw new SourceSyncError("invalid_input")
  const abort = () => {
    if (signal?.aborted) throw new SourceSyncError("aborted")
  }
  abort()
  // worker 已在选源前刷新时直接复用同一结果，避免同轮重复拉取。
  const inventory =
    input.inventory ?? (await refreshSourceSnapshot(input.store, input.reader, signal))
  const now = inventory.syncedAt
  if (inventory.failure || !inventory.reader) {
    const failure = inventory.failure ?? "sync_failed"
    for (const sourceKey of sourceKeys) input.state.fail(sourceKey, historySince, now, failure)
    return sourceKeys.map((sourceKey) => ({
      sourceKey,
      pages: 0,
      entries: 0,
      coverage: "failed" as const,
      failure,
    }))
  }
  const reader = inventory.reader
  const sources = inventory.sources.filter(
    (source) => source.origin !== "generated" && !source.key.startsWith("generated:"),
  )
  const selected = sourceKeys
    .map((sourceKey, index) => ({
      sourceKey,
      source: sources.find((item) => item.key === sourceKey),
      index,
      previous: input.state.state(sourceKey),
    }))
    .sort(
      (left, right) =>
        sourcePriority(left.previous) - sourcePriority(right.previous) ||
        // 同为已覆盖来源时先刷新最久未成功采集的，避免预算较小时尾部来源永远不更新。
        (left.previous?.lastSuccessAt ?? "").localeCompare(right.previous?.lastSuccessAt ?? "") ||
        left.index - right.index,
    )
  const membershipKeys = new Set([
    ...membershipListKeys,
    ...selected.flatMap(({ source }) => (source?.kind === "list" ? [source.key] : [])),
  ])
  const membershipSources = [...membershipKeys].flatMap((key) => {
    const source = sources.find((candidate) => candidate.key === key && candidate.kind === "list")
    if (source) return [source]
    input.state.unknownListMembership(key, now, "source_missing")
    return []
  })
  // 规则引用的 List 只同步成员资格，不会加入 ready，因此不会扩大条目采集范围。
  inventory.membershipKeys ??= new Set<string>()
  const membershipsToSync = membershipSources.filter(
    (source) => !inventory.membershipKeys!.has(source.key),
  )
  await syncListMemberships(reader, input.state, membershipsToSync, now, signal)
  for (const source of membershipsToSync) inventory.membershipKeys.add(source.key)

  const progress = new Map<string, { pages: number; entries: number }>()
  const ready = [] as Array<{
    sourceKey: string
    source: Source
    current: SourceSyncState | null
    done: boolean
  }>
  for (const { sourceKey, source } of selected) {
    abort()
    if (!source) {
      input.state.fail(sourceKey, historySince, now, "source_missing")
      continue
    }
    ready.push({ sourceKey, source, current: null, done: false })
  }

  let remaining = pageBudget
  const attempted = new Set<string>()
  // 每轮每个来源最多先取一页；来源多于预算时，下一轮会优先未取到页的 budget 状态。
  while (remaining > 0 && ready.some((item) => !item.done)) {
    // 不同来源最多4页并行；同一来源仍严格按游标串行，预算在发请求前扣除。
    const round = ready
      .filter((item) => !item.done)
      .sort(
        (a, b) => (progress.get(a.sourceKey)?.pages ?? 0) - (progress.get(b.sourceKey)?.pages ?? 0),
      )
      .slice(0, Math.min(4, remaining))
    await Promise.all(
      round.map(async (item) => {
        remaining -= 1
        const { sourceKey, source } = item
        const current =
          item.current ??
          input.state.begin(
            sourceKey,
            historySince,
            now,
            input.refreshHeadSourceKeys?.includes(sourceKey),
            input.incremental,
          )
        try {
          abort()
          attempted.add(sourceKey)
          const page = await reader.page(source, {
            cursor: current.cursor ?? undefined,
            limit: pageSize,
          })
          abort()
          const currentProgress = progress.get(sourceKey) ?? { pages: 0, entries: 0 }
          currentProgress.pages += 1
          currentProgress.entries += page.entries.length
          progress.set(sourceKey, currentProgress)
          const timestampGap = page.pageFull && page.boundaryCount > 1
          const repeatedCursor = page.pageFull && page.nextCursor === current.cursor
          const reachedHistory =
            page.entries.length > 0 &&
            page.entries.every(
              (entry) => entry.publishedAt < (input.state.scanSince(sourceKey) ?? historySince),
            )
          const coverage: SourceCoverage =
            timestampGap || repeatedCursor
              ? "timestamp_boundary"
              : !page.pageFull
                ? "end"
                : reachedHistory
                  ? "history_boundary"
                  : remaining === 0
                    ? "budget"
                    : "pending"
          const pending = coverage === "pending" || coverage === "budget"
          // 正文、自动化输入和游标一同提交；崩溃后只会从已保存游标继续。
          input.store.transaction(() => {
            for (const entry of page.entries) input.store.saveListedEntry(entry)
            input.state.savePage({
              sourceKey,
              cursor: coverage === "timestamp_boundary" ? current.cursor : page.nextCursor,
              historySince,
              coverage,
              coverageBoundary: page.nextCursor,
              pending,
              now,
            })
          })
          item.current = input.state.state(sourceKey)!
          if (!pending) item.done = true
        } catch (error) {
          if (error instanceof SourceSyncError && error.code === "aborted") throw error
          input.state.fail(sourceKey, historySince, now, syncFailure(error))
          item.done = true
        }
      }),
    )
  }
  if (remaining === 0) {
    for (const { sourceKey } of ready) {
      const state = input.state.state(sourceKey)
      // 未轮到的来源写成 budget；已完整覆盖的旧状态必须保留，不能伪装为待补。
      if (!state || (state.pending && !attempted.has(sourceKey)) || state.coverage === "pending")
        input.state.budget(sourceKey, historySince, now)
    }
  }
  return selected.map(({ sourceKey }) => {
    const state = input.state.state(sourceKey)
    const value = progress.get(sourceKey) ?? { pages: 0, entries: 0 }
    // 旧覆盖状态仍是真实历史，但本轮未采集的来源必须明确交给续采，不能算成本轮完成。
    const deferred =
      remaining === 0 &&
      !attempted.has(sourceKey) &&
      ready.some((item) => item.sourceKey === sourceKey)
    return {
      sourceKey,
      pages: value.pages,
      entries: value.entries,
      coverage: deferred ? "budget" : (state?.coverage ?? "failed"),
      failure: deferred ? null : state ? state.failure : "source_missing",
    }
  })
}

function sourcePriority(state: SourceSyncState | null): number {
  // 无游标的 budget 表示上一批从未取到该来源，必须先于已推进游标的待补来源。
  if (state?.pending && state.coverage === "budget" && state.cursor === null) return 0
  if (state?.pending) return 1
  if (!state) return 2
  return 3
}

async function syncListMemberships(
  reader: FoloReader,
  state: SourceSyncStore,
  sources: Source[],
  now: string,
  signal?: AbortSignal,
) {
  for (const source of sources) {
    if (signal?.aborted) throw new SourceSyncError("aborted")
    try {
      state.saveListMembership(source.key, await reader.listMembers(source.id), now)
    } catch (error) {
      // 读取失败不能把旧成员快照写成空集合；条件层会得到 unknown。
      state.unknownListMembership(source.key, now, syncFailure(error))
    }
  }
}

function syncFailure(error: unknown): string {
  return error instanceof FoloReadError ? error.code : "sync_failed"
}

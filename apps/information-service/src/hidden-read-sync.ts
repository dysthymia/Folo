import type { DatabaseSync } from "node:sqlite"

import type { ContentOriginalReads } from "./content-original-reads"
import type { FoloReader, SourceEntry } from "./folo"
import { sqliteBusyCode, sqliteWriteTransaction, waitForWorkerSqliteWrite } from "./sqlite-write"

type RecentReason = "subscription" | "block"
type Reason = "dedupe" | "story" | "roundup" | RecentReason
export type PendingHiddenRead = {
  sourceKey: string
  id: string
  inbox: boolean
  reason: Reason
  attempts: number
  observed?: SourceEntry
}
const officialId = /^\d+$/u
const officialSource = /^(?:feed|inbox|list)\/.+$/u

/** 只提交启用后新隐藏的条目；历史快照只用于排除，不能进入发送队列。 */
export class HiddenReadOutbox {
  constructor(
    private readonly db: DatabaseSync,
    private readonly originalReads?: ContentOriginalReads,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hidden_read_outbox (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL,
        reason TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner_id, source_key, item_id, reason)
      );
      CREATE INDEX IF NOT EXISTS hidden_read_due ON hidden_read_outbox(owner_id, next_at) WHERE done=0;
      CREATE INDEX IF NOT EXISTS hidden_read_identity ON hidden_read_outbox(owner_id,item_id);
      CREATE TABLE IF NOT EXISTS hidden_read_activation (owner_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS hidden_read_baseline (
        owner_id TEXT NOT NULL,item_id TEXT NOT NULL,PRIMARY KEY(owner_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS hidden_read_recent_activation (
        owner_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hidden_read_observations (
        owner_id TEXT NOT NULL, source_key TEXT NOT NULL, item_id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_key,item_id)
      );

      -- 跟随提交成功的隐藏方，排队记录与去重结果一起落库。
      DROP TRIGGER IF EXISTS hidden_read_new_duplicate;
      CREATE TRIGGER IF NOT EXISTS hidden_read_new_duplicate_v2 AFTER UPDATE OF duplicate ON content_dedupe_pairs
      WHEN NEW.duplicate=1 AND OLD.duplicate=0 AND NEW.roundup_protected=0
      BEGIN
        INSERT OR IGNORE INTO hidden_read_outbox(owner_id,source_key,item_id,reason)
        SELECT i.owner_id,i.source_key,i.item_id,'dedupe'
        FROM content_dedupe_items i JOIN content_tag_items t
        ON t.owner_id=i.owner_id AND t.source_key=i.source_key AND t.item_id=i.item_id
        WHERE i.seq=NEW.hide_seq AND i.owner_id=NEW.owner_id AND t.read_state=0
          AND EXISTS (SELECT 1 FROM hidden_read_activation a WHERE a.owner_id=i.owner_id)
          AND NOT EXISTS (SELECT 1 FROM hidden_read_baseline b WHERE b.owner_id=i.owner_id AND b.item_id=i.item_id);
      END;

      -- 首次入组是新的隐藏动作，原文曾命中过其他规则也要处理。已有成员和成功回执不重放。
      DROP INDEX IF EXISTS hidden_read_sendable;
      DROP TRIGGER IF EXISTS hidden_read_roundup_members;
      CREATE TRIGGER IF NOT EXISTS hidden_read_roundup_members_v2 AFTER INSERT ON content_roundup_confirmed
      WHEN NEW.initial_read=0
      BEGIN
        INSERT OR IGNORE INTO hidden_read_outbox(owner_id,source_key,item_id,reason)
        SELECT NEW.owner_id,NEW.source_key,NEW.item_id,'roundup'
        WHERE EXISTS (
          SELECT 1 FROM content_tag_items t WHERE t.owner_id=NEW.owner_id AND t.source_key=NEW.source_key
            AND t.item_id=NEW.item_id AND t.read_state=0
        )
        AND EXISTS (SELECT 1 FROM hidden_read_activation a WHERE a.owner_id=NEW.owner_id)
        AND NOT EXISTS (SELECT 1 FROM hidden_read_outbox q WHERE q.owner_id=NEW.owner_id AND q.item_id=NEW.item_id AND q.done=1);
      END;

      -- 仅对新修订首次覆盖的原文排队，引用但未覆盖的原文仍可独立阅读。
      DROP TRIGGER IF EXISTS hidden_read_story_additions;
      CREATE TRIGGER IF NOT EXISTS hidden_read_story_coverages AFTER INSERT ON content_story_revisions
      BEGIN
        INSERT OR IGNORE INTO hidden_read_outbox(owner_id,source_key,item_id,reason)
        SELECT NEW.owner_id,t.source_key,t.item_id,'story'
        FROM json_each(NEW.body,'$.sources') s JOIN content_tag_items t
        ON t.owner_id=NEW.owner_id AND t.source_key=json_extract(s.value,'$.sourceKey')
          AND t.item_id=json_extract(s.value,'$.id')
        WHERE t.read_state=0
          AND (json_type(NEW.body,'$.coveredSourceIds') IS NULL OR EXISTS (
            SELECT 1 FROM json_each(NEW.body,'$.coveredSourceIds') covered WHERE covered.value=t.item_id
          ))
          AND EXISTS (SELECT 1 FROM hidden_read_activation a WHERE a.owner_id=t.owner_id)
          AND NOT EXISTS (SELECT 1 FROM hidden_read_baseline b WHERE b.owner_id=t.owner_id AND b.item_id=t.item_id)
          AND NOT EXISTS (
          SELECT 1 FROM content_story_revisions old, json_each(old.body,'$.sources') p
          WHERE old.owner_id=NEW.owner_id AND old.story_id=NEW.story_id AND old.revision<NEW.revision
          AND json_extract(p.value,'$.id')=t.item_id
          AND (json_type(old.body,'$.coveredSourceIds') IS NULL OR EXISTS (
            SELECT 1 FROM json_each(old.body,'$.coveredSourceIds') covered WHERE covered.value=t.item_id
          ))
        );
      END;
    `)
  }

  isActive(owner: string) {
    return !!this.db.prepare("SELECT 1 FROM hidden_read_activation WHERE owner_id=?").get(owner)
  }

  activate(owner: string, existingHiddenIds: () => Set<string>) {
    if (this.isActive(owner)) return null
    // 在写事务外计算投影，让规则缓存复用且不阻塞网页写入。只在提交时短暂持锁。
    const version = this.db.prepare("PRAGMA data_version")
    const before = version.get()?.data_version
    const excluded = existingHiddenIds()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      if (this.isActive(owner)) {
        this.db.exec("COMMIT")
        return null
      }
      // 若其他进程在快照期间写过库，下轮重新取名单，避免启用与恢复操作互相覆盖。
      if (version.get()?.data_version !== before) {
        this.db.exec("ROLLBACK")
        return null
      }
      const insert = this.db.prepare("INSERT OR IGNORE INTO hidden_read_baseline VALUES(?,?)")
      for (const id of excluded) insert.run(owner, id)
      this.db.prepare("INSERT INTO hidden_read_activation VALUES(?)").run(owner)
      this.db.exec("COMMIT")
      return { historicalExcluded: excluded.size }
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  recentStart(owner: string, now: number) {
    // 新增的两种行为自本机首次启用起生效，和旧去重/综述的已读历史分别记录。
    const get = this.db.prepare(
      "SELECT started_at FROM hidden_read_recent_activation WHERE owner_id=?",
    )
    const before = get.get(owner)
    if (before) return Number(before.started_at)
    this.db
      .prepare("INSERT OR IGNORE INTO hidden_read_recent_activation VALUES(?,?)")
      .run(owner, now)
    return Number(get.get(owner)!.started_at)
  }

  queueRecent(
    owner: string,
    values: readonly { entry: SourceEntry; reason: RecentReason }[],
    now: number,
  ) {
    if (!values.length) return 0
    const since = this.recentStart(owner, now)
    const enqueue = this.db.prepare(`
      INSERT OR IGNORE INTO hidden_read_outbox(owner_id,source_key,item_id,reason)
      SELECT ?,?,?,? WHERE NOT EXISTS(
        SELECT 1 FROM hidden_read_outbox WHERE owner_id=? AND item_id=? AND done=1
      ) AND NOT EXISTS(SELECT 1 FROM hidden_read_baseline WHERE owner_id=? AND item_id=?)
    `)
    const observe = this.db.prepare(`
      INSERT INTO hidden_read_observations VALUES(?,?,?,?)
      ON CONFLICT(owner_id,source_key,item_id) DO UPDATE SET body=excluded.body
    `)
    let queued = 0
    return sqliteWriteTransaction(this.db, () => {
      for (const { entry, reason } of values) {
        const insertedAt = Date.parse(entry.insertedAt ?? "")
        if (
          entry.read !== false ||
          !(insertedAt >= since && insertedAt <= now) ||
          !officialId.test(entry.id) ||
          !officialSource.test(entry.sourceKey)
        )
          continue
        const result = enqueue.run(
          owner,
          entry.sourceKey,
          entry.id,
          reason,
          owner,
          entry.id,
          owner,
          entry.id,
        )
        if (result.changes) {
          // 只保存待同步的已核实原文，避免把隐藏订阅导入 AI 规则队列。
          observe.run(owner, entry.sourceKey, entry.id, JSON.stringify(entry))
          queued++
        }
      }
      return queued
    })
  }

  pending(owner: string, now: number): PendingHiddenRead[] {
    return this.db
      .prepare(
        `
      SELECT q.source_key,q.item_id,q.reason,q.attempts,o.body AS observed FROM hidden_read_outbox q
      LEFT JOIN hidden_read_observations o USING(owner_id,source_key,item_id)
      WHERE q.owner_id=? AND q.done=0 AND q.next_at<=? ORDER BY q.next_at,q.rowid LIMIT 50
    `,
      )
      .all(owner, now)
      .map((row) => ({
        sourceKey: String(row.source_key),
        id: String(row.item_id),
        inbox: String(row.source_key).startsWith("inbox/"),
        reason: row.reason as Reason,
        attempts: Number(row.attempts),
        ...(row.observed && { observed: JSON.parse(String(row.observed)) as SourceEntry }),
      }))
  }

  currentRead(owner: string, item: PendingHiddenRead): boolean | null {
    const row = this.db
      .prepare(
        `
      SELECT json_extract(e.body,'$.read') AS source_read,t.read_state AS tag_read
      FROM sources s LEFT JOIN entries e ON e.source_key=s.key AND e.id=?
      LEFT JOIN content_tag_items t ON t.owner_id=? AND t.source_key=s.key AND t.item_id=?
      WHERE s.key=? AND s.active=1
    `,
      )
      .get(item.id, owner, item.id, item.sourceKey)
    // 已核对的原文读态优先于采集旧正文时保存的状态，也允许用户手动改回未读。
    const official = row && this.originalReads?.known(owner, item.sourceKey, item.id)
    if (official !== undefined) return official
    if (row?.source_read === 1 || row?.tag_read === 1) return true
    return row && (row.source_read === 0 || row.tag_read === 0 || item.observed?.read === false)
      ? false
      : null
  }

  discard(owner: string, item: PendingHiddenRead) {
    this.db
      .prepare(
        `DELETE FROM hidden_read_outbox WHERE owner_id=? AND source_key=? AND item_id=? AND reason=? AND done=0`,
      )
      .run(owner, item.sourceKey, item.id, item.reason)
    if (item.observed) {
      this.db
        .prepare(
          `DELETE FROM hidden_read_observations WHERE owner_id=? AND source_key=? AND item_id=?
        AND NOT EXISTS(SELECT 1 FROM hidden_read_outbox WHERE owner_id=? AND source_key=? AND item_id=? AND done=0)`,
        )
        .run(owner, item.sourceKey, item.id, owner, item.sourceKey, item.id)
    }
  }

  complete(
    owner: string,
    items: PendingHiddenRead[],
    receipt?: { syncId: number | void; started: number },
  ) {
    // 同一官方条目可跨来源或跨多个规则命中，保留已发送记号以免再次覆盖人工设回未读。
    const stmt = this.db.prepare(
      `UPDATE hidden_read_outbox SET done=1 WHERE owner_id=? AND item_id=?`,
    )
    const dropObservation = this.db.prepare(
      "DELETE FROM hidden_read_observations WHERE owner_id=? AND item_id=?",
    )
    sqliteWriteTransaction(this.db, () => {
      if (receipt && this.originalReads && items.length) {
        // 只应用本次官方成功的写入；旧的已发送记号不能覆盖后来人工恢复的未读。
        this.originalReads.apply(
          owner,
          items[0]!.inbox,
          items.map(({ id }) => ({ id, read: true })),
          receipt.syncId ?? undefined,
          receipt.started,
        )
      }
      for (const item of items) {
        stmt.run(owner, item.id)
        dropObservation.run(owner, item.id)
      }
    })
  }

  retry(owner: string, items: PendingHiddenRead[], now: number) {
    const stmt = this.db.prepare(`
      UPDATE hidden_read_outbox SET attempts=attempts+1,next_at=?
      WHERE owner_id=? AND source_key=? AND item_id=? AND reason=? AND done=0
    `)
    for (const item of items) {
      const delay = Math.min(900_000, 30_000 * 2 ** Math.min(item.attempts, 5))
      stmt.run(now + delay, owner, item.sourceKey, item.id, item.reason)
    }
  }

  waitForWrite<T>(operation: () => T) {
    return waitForWorkerSqliteWrite(this.db, operation)
  }

  alreadySent(owner: string, itemId: string) {
    return !!this.db
      .prepare(`SELECT 1 FROM hidden_read_outbox WHERE owner_id=? AND item_id=? AND done=1 LIMIT 1`)
      .get(owner, itemId)
  }
}

export async function syncNewHiddenReads(options: {
  ownerId: () => string | null
  outbox: HiddenReadOutbox
  allowed: () => boolean
  hidden: (items: readonly PendingHiddenRead[]) => (item: PendingHiddenRead) => boolean
  reader: () => Promise<
    Pick<FoloReader, "session"> & {
      markEntriesRead: (
        ids: string[],
        inbox: boolean,
        signal: AbortSignal,
      ) => Promise<number | void>
    }
  >
  signal: AbortSignal
  now?: () => number
}) {
  const { outbox, signal } = options
  const now = options.now ?? Date.now
  const owner = options.ownerId()
  if (!owner || signal.aborted || !options.allowed()) return null
  const pending = outbox.pending(owner, now())
  if (!pending.length) return null
  const belongs = () => !signal.aborted && options.ownerId() === owner && options.allowed()
  const candidates = await outbox.waitForWrite(() =>
    belongs()
      ? pending.filter((item) => {
          if (!officialId.test(item.id) || !officialSource.test(item.sourceKey)) {
            outbox.discard(owner, item)
            return false
          }
          if (outbox.alreadySent(owner, item.id) || outbox.currentRead(owner, item) === true) {
            outbox.complete(owner, [item])
            return false
          }
          return true
        })
      : [],
  )
  if (!candidates.length) return null
  const eligible = (items: PendingHiddenRead[]) => {
    const isHidden = options.hidden(items)
    return items.filter((item) => {
      if (!isHidden(item) || outbox.currentRead(owner, item) !== false) {
        outbox.discard(owner, item)
        return false
      }
      return true
    })
  }
  const first = await outbox.waitForWrite(() => (belongs() ? eligible(candidates) : []))
  if (!first.length) return null
  let synced = 0
  try {
    const reader = await options.reader()
    if (!belongs()) return null
    if ((await reader.session()).ownerId !== owner) throw new Error("hidden_read_account_mismatch")
    // 账户核验是异步操作，在每个官方请求前重新核对当前仍隐藏的原文。
    for (const inbox of [false, true]) {
      if (!belongs()) return { synced }
      const group = first.filter((item) => item.inbox === inbox)
      if (!group.length) continue
      const batch = await outbox.waitForWrite(() => (belongs() ? eligible(group) : []))
      if (!batch.length) continue
      const ids = [...new Set(batch.map((item) => item.id))]
      const started = now()
      const syncId = await reader.markEntriesRead(ids, inbox, signal)
      // 官方已回执时只重试本地结案，不能因为写入等待再次提交已读请求。
      await outbox.waitForWrite(() => outbox.complete(owner, batch, { syncId, started }))
      synced += ids.length
    }
    return { synced }
  } catch (error) {
    if (sqliteBusyCode(error)) throw error
    if (belongs()) await outbox.waitForWrite(() => outbox.retry(owner, first, now()))
    // 网络或登录失败只推迟读态同步，不阻塞标签、去重、综述通道。
    return { synced, deferred: true }
  }
}

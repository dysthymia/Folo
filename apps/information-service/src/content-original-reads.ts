import type { DatabaseSync } from "node:sqlite"

import type { ContentTagEntry } from "./content-tags"
import type { FoloReader } from "./folo"
import { sqliteBusyCode, sqliteWriteTransaction, waitForWorkerSqliteWrite } from "./sqlite-write"

type Target = { sourceKey: string; id: string; publishedAt: string }
type Observation = { id: string; read: boolean | null }
const day = 24 * 60 * 60_000

// 这里只保存核对时间及官方变更序号；读态仍放在原有条目索引中。
export class ContentOriginalReads {
  constructor(
    private readonly db: DatabaseSync,
    private readonly shouldQueue: (entry: ContentTagEntry, now: number) => boolean,
  ) {
    db.exec("SAVEPOINT install_original_reads")
    try {
      const installed = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='content_read_checks'")
        .get()
      db.exec(`
        CREATE TABLE IF NOT EXISTS content_read_checks (
          owner_id TEXT NOT NULL,source_key TEXT NOT NULL,item_id TEXT NOT NULL,published_at TEXT NOT NULL,
          checked_at INTEGER NOT NULL DEFAULT 0,sync_id INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(owner_id,source_key,item_id)
        );
        CREATE INDEX IF NOT EXISTS content_read_due ON content_read_checks(owner_id,checked_at,source_key,published_at DESC);
        CREATE INDEX IF NOT EXISTS content_read_identity ON content_read_checks(owner_id,item_id);
        CREATE TABLE IF NOT EXISTS content_read_cursors(owner_id TEXT PRIMARY KEY,sync_id INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS content_read_track AFTER INSERT ON content_tag_items
        WHEN NEW.item_id<>'' AND NEW.item_id NOT GLOB '*[^0-9]*' BEGIN
          INSERT OR IGNORE INTO content_read_checks(owner_id,source_key,item_id,published_at)
          VALUES(NEW.owner_id,NEW.source_key,NEW.item_id,NEW.published_at);
        END;
        CREATE TRIGGER IF NOT EXISTS content_read_date AFTER UPDATE OF published_at ON content_tag_items
        WHEN NEW.published_at<>OLD.published_at BEGIN
          UPDATE content_read_checks SET published_at=NEW.published_at
          WHERE owner_id=NEW.owner_id AND source_key=NEW.source_key AND item_id=NEW.item_id;
        END;
      `)
      if (!installed) {
        // 历史缓存从未与官方逐项核对，优先校准，也不拿它为旧原文建立新汇总。
        db.exec(`INSERT INTO content_read_checks(owner_id,source_key,item_id,published_at,checked_at)
          SELECT owner_id,source_key,item_id,published_at,-1 FROM content_tag_items
          WHERE item_id<>'' AND item_id NOT GLOB '*[^0-9]*'`)
      }
      db.exec("RELEASE install_original_reads")
    } catch (error) {
      db.exec("ROLLBACK TO install_original_reads; RELEASE install_original_reads")
      throw error
    }
  }

  known(owner: string, sourceKey: string, id: string): boolean | null | undefined {
    // Look up this article's mirrors before filtering confirmed receipts. The due-date
    // index would scan all of the owner's confirmed articles on every lookup.
    if (!/^(?:feed|list|inbox)\//u.test(sourceKey) || !/^\d+$/u.test(id)) return undefined
    const row = this.db
      .prepare(
        `SELECT i.read_state FROM content_read_checks c INDEXED BY content_read_identity JOIN content_tag_items i
      USING(owner_id,source_key,item_id) WHERE c.owner_id=? AND c.item_id=? AND c.checked_at>0
      AND (c.source_key LIKE 'inbox/%')=? ORDER BY c.sync_id DESC,c.checked_at DESC LIMIT 1`,
      )
      .get(owner, id, Number(sourceKey.startsWith("inbox/")))
    if (!row) return undefined
    return row.read_state === null ? null : row.read_state === 1
  }

  cursor(owner: string) {
    const row = this.db
      .prepare("SELECT sync_id FROM content_read_cursors WHERE owner_id=?")
      .get(owner)
    return row ? Number(row.sync_id) : null
  }

  hasItems(owner: string) {
    return !!this.db
      .prepare("SELECT 1 FROM content_read_checks WHERE owner_id=? LIMIT 1")
      .get(owner)
  }

  requireCheck(owner: string, source: string, id: string) {
    this.db
      .prepare(
        "UPDATE content_read_checks SET checked_at=-1 WHERE owner_id=? AND source_key=? AND item_id=? AND checked_at=0",
      )
      .run(owner, source, id)
  }

  setCursor(owner: string, cursor: number, reset = false) {
    if (reset) {
      // 日志已过保留期时，从新锚点逐页重建；不拿旧回执推断用户当前的读态。
      this.db
        .prepare("UPDATE content_read_checks SET checked_at=-1,sync_id=0 WHERE owner_id=?")
        .run(owner)
      this.db
        .prepare("UPDATE content_tag_members SET read_state=read_state WHERE owner_id=?")
        .run(owner)
    }
    this.db.prepare("INSERT OR REPLACE INTO content_read_cursors VALUES(?,?)").run(owner, cursor)
  }

  targets(owner: string, now: number, skip: readonly string[]): Target[] {
    const select = this.db.prepare(`SELECT source_key,item_id,published_at FROM content_read_checks
      WHERE owner_id=? AND checked_at<=? AND source_key NOT IN (SELECT value FROM json_each(?))
      ORDER BY checked_at,source_key,published_at DESC LIMIT 1`)
    const targets: Target[] = []
    // 一轮各取三个不同来源的整页，避开长时间同步扫描及针对每篇原文的请求。
    while (targets.length < 3) {
      const row = select.get(
        owner,
        now - day,
        JSON.stringify([...skip, ...targets.map((t) => t.sourceKey)]),
      )
      if (!row) break
      targets.push({
        sourceKey: String(row.source_key),
        id: String(row.item_id),
        publishedAt: String(row.published_at),
      })
    }
    return targets
  }

  apply(
    owner: string,
    inbox: boolean,
    items: readonly Observation[],
    syncId: number | undefined,
    started: number,
    onlySource?: string,
  ) {
    const lookup = this.db.prepare(`SELECT c.source_key,c.checked_at,c.sync_id,i.read_state,
      CASE WHEN i.status='missing' THEN i.payload END AS missing FROM content_read_checks c
      JOIN content_tag_items i USING(owner_id,source_key,item_id)
      WHERE c.owner_id=? AND c.item_id=? AND (c.source_key LIKE 'inbox/%')=?`)
    const item = this.db
      .prepare(`UPDATE content_tag_items SET read_state=?,payload=json_set(payload,'$.read',json(?)),
      status=CASE WHEN ? THEN 'pending' ELSE status END,updated_at=CASE WHEN ? THEN ? ELSE updated_at END
      WHERE owner_id=? AND source_key=? AND item_id=?`)
    const members = this.db.prepare(`UPDATE content_tag_members SET read_state=?
      WHERE owner_id=? AND source_key=? AND item_id=?`)
    const check = this.db.prepare(`UPDATE content_read_checks SET checked_at=?,sync_id=?
      WHERE owner_id=? AND source_key=? AND item_id=?`)
    let changed = 0
    for (const { id, read } of items) {
      const value = read === null ? null : Number(read)
      for (const row of lookup.all(owner, id, Number(inbox))) {
        if (onlySource && row.source_key !== onlySource) continue
        const version = syncId ?? Number(row.sync_id)
        // HTTP 旧页、较早的变更都不能覆盖已提交的较新回执或人工设回未读。
        if (
          Number(row.sync_id) > version ||
          (Number(row.sync_id) === version && Number(row.checked_at) > started)
        )
          continue
        const key = [owner, String(row.source_key), id] as const
        if (row.read_state !== value) {
          // 原先因已读超期而未打标签的原文，改回未读后按现行规则重新取得资格。
          const queue = Number(
            !!row.missing &&
              this.shouldQueue({ ...JSON.parse(String(row.missing)), read }, started),
          )
          item.run(value, JSON.stringify(read), queue, queue, started, ...key)
          changed++
        }
        if (row.read_state !== value || Number(row.checked_at) < 0) {
          // 历史原文即便读态相同，也需让汇总重新评估刚完成核对的主题。
          members.run(value, ...key)
        }
        check.run(started, version, ...key)
      }
    }
    return changed
  }

  transaction<T>(operation: () => T): T {
    return sqliteWriteTransaction(this.db, operation)
  }

  waitForWrite<T>(operation: () => T) {
    return waitForWorkerSqliteWrite(this.db, operation)
  }
}

type Reader = Pick<FoloReader, "session" | "readSyncHead" | "readChanges" | "originalReadPage">

export class ContentReadSync {
  private nextPoll = 0
  private nextCheck = 0
  private session?: { owner: string; reader: Reader; until: number }
  private retrySources = new Map<string, number>()
  constructor(
    private readonly reads: ContentOriginalReads,
    private readonly ownerId: () => string | null,
    private readonly reader: () => Promise<Reader>,
  ) {}

  async run(signal: AbortSignal, now = Date.now()) {
    const owner = this.ownerId()
    if (!owner || signal.aborted || now < this.nextCheck) return
    this.nextCheck = now + 15_000
    if (!this.reads.hasItems(owner)) return
    const active = () => !signal.aborted && this.ownerId() === owner
    try {
      if (this.session?.owner !== owner || now >= this.session.until) {
        const reader = await this.reader()
        if ((await reader.session()).ownerId !== owner || !active()) return
        this.session = { owner, reader, until: now + 60_000 }
      }
      const { reader } = this.session
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      let cursor = this.reads.cursor(owner)
      if (cursor === null) {
        cursor = await reader.readSyncHead(requestSignal)
        if (!active()) return
        await this.reads.waitForWrite(() => {
          if (active()) this.reads.setCursor(owner, cursor!)
        })
      }
      let changed = 0
      if (now >= this.nextPoll) {
        const delta = await reader.readChanges(cursor, requestSignal)
        if (!active()) return
        if (delta.reset) {
          const head = await reader.readSyncHead(requestSignal)
          if (!active()) return
          await this.reads.waitForWrite(() =>
            this.reads.transaction(() => {
              if (active()) this.reads.setCursor(owner, head, true)
            }),
          )
          this.nextCheck = 0
          return
        }
        changed += await this.reads.waitForWrite(() =>
          this.reads.transaction(() => {
            if (!active()) return 0
            let applied = 0
            for (const event of delta.changes)
              applied += this.reads.apply(
                owner,
                event.inbox,
                event.ids.map((id) => ({ id, read: event.read })),
                event.syncId,
                now,
              )
            if (delta.cursor !== cursor) this.reads.setCursor(owner, delta.cursor)
            return applied
          }),
        )
        cursor = delta.cursor
        if (delta.more) {
          this.nextCheck = 0
          return { changed }
        }
        this.nextPoll = now + 15_000
      }
      for (const [source, until] of this.retrySources)
        if (until <= now) this.retrySources.delete(source)
      const targets = this.reads.targets(owner, now, [...this.retrySources.keys()])
      // 首次校准和之后的定期核对只取列表中的显式读态；缺失、删除或无权限都不能推断成已读。
      const pages = await Promise.allSettled(
        targets.map((target) => reader.originalReadPage(target, requestSignal)),
      )
      if (!active()) return
      for (const [i, page] of pages.entries()) {
        const target = targets[i]!
        if (page.status !== "fulfilled") {
          this.retrySources.set(target.sourceKey, now + 60_000)
          continue
        }
        const observations = page.value.filter((row) => row.read !== null)
        const inbox = target.sourceKey.startsWith("inbox/")
        changed += await this.reads.waitForWrite(() =>
          this.reads.transaction(() => {
            if (!active()) return 0
            let count = this.reads.apply(owner, inbox, observations, cursor, now)
            if (!observations.some((row) => row.id === target.id)) {
              // List 移除成员、条目删除或读态缺失只影响本次取样，不反转其他来源已核实的值。
              const last = this.reads.known(owner, target.sourceKey, target.id)
              count += this.reads.apply(
                owner,
                inbox,
                [{ id: target.id, read: last ?? null }],
                cursor,
                now,
                target.sourceKey,
              )
            }
            return count
          }),
        )
      }
      if (targets.length) this.nextCheck = 0
      return targets.length || changed
        ? { changed, pages: pages.filter((p) => p.status === "fulfilled").length }
        : undefined
    } catch (error) {
      if (sqliteBusyCode(error)) throw error
      // 网络故障保留游标和已有读态，到下一轮再试，不中断其他后台工作。
      this.session = undefined
      return
    }
  }
}

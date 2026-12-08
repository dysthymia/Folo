import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { afterEach, describe, expect, it, vi } from "vitest"

import { HiddenReadOutbox, syncNewHiddenReads } from "./hidden-read-sync"

const connections: DatabaseSync[] = []
const temporaryDirectories: string[] = []
afterEach(() => {
  for (const db of connections.splice(0)) db.close()
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture(path = ":memory:") {
  const db = new DatabaseSync(path)
  connections.push(db)
  // 只准备队列触发器依赖的业务表；以下测试验证持久化结果到官方写入的边界。
  db.exec(`
    CREATE TABLE sources (key TEXT PRIMARY KEY,active INTEGER);
    CREATE TABLE entries (source_key TEXT,id TEXT,body TEXT);
    CREATE TABLE content_dedupe_pairs (owner_id TEXT,pair_key TEXT,hide_seq INTEGER,duplicate INTEGER,roundup_protected INTEGER DEFAULT 0);
    CREATE TABLE content_dedupe_items (seq INTEGER,owner_id TEXT,source_key TEXT,item_id TEXT);
    CREATE TABLE content_tag_items (owner_id TEXT,source_key TEXT,item_id TEXT,read_state INTEGER);
    CREATE TABLE content_story_revisions (owner_id TEXT,story_id TEXT,revision INTEGER,body TEXT);
    CREATE TABLE content_roundup_confirmed (owner_id TEXT,source_key TEXT,item_id TEXT,initial_read INTEGER);
    INSERT INTO sources VALUES('feed/a',1),('inbox/b',1),('x_search/c',1);
    INSERT INTO content_dedupe_items VALUES(1,'owner','feed/a','101'),(2,'owner','feed/a','102'),
      (3,'owner','feed/a','103'),(4,'owner','inbox/b','104'),(5,'owner','x_search/c','105');
    INSERT INTO content_tag_items VALUES('owner','feed/a','101',0),('owner','feed/a','102',0),
      ('owner','feed/a','103',0),('owner','inbox/b','104',0),('owner','x_search/c','105',0);
    INSERT INTO content_dedupe_pairs(owner_id,pair_key,hide_seq,duplicate) VALUES('owner','historical',1,1),('owner','fresh',2,0),
      ('owner','unapplied',3,0),('owner','inbox',4,0),('owner','virtual',5,0);
    INSERT INTO content_story_revisions VALUES('owner','cts_b',1,'{"sources":[{"sourceKey":"feed/a","id":"101"}]}');
  `)
  const outbox = new HiddenReadOutbox(db)
  const session = vi.fn(async () => ({ ownerId: "owner", expiresAt: null }))
  const markEntriesRead = vi.fn(async () => {})
  const signal = new AbortController().signal
  const run = (hiddenIds: string[], time = 0, allowed = true) =>
    syncNewHiddenReads({
      ownerId: () => "owner",
      outbox,
      allowed: () => allowed,
      hidden: () => (item) => hiddenIds.includes(item.id),
      reader: async () => ({ session, markEntriesRead }),
      signal,
      now: () => time,
    })
  const decide = (key: string) =>
    db.prepare("UPDATE content_dedupe_pairs SET duplicate=1 WHERE pair_key=?").run(key)
  return { db, outbox, run, decide, signal, session, markEntriesRead }
}

describe("新隐藏结果的已读同步", () => {
  it("官方成功回执遇到写锁时只补写本地，下一轮不会再发已读请求", async () => {
    const directory = mkdtempSync(join(tmpdir(), "folo-hidden-receipt-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "receipt.sqlite")
    const { db, outbox, run, decide, markEntriesRead } = fixture(path)
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000")
    const competing = new DatabaseSync(path, { timeout: 0 })
    connections.push(competing)
    outbox.activate("owner", () => new Set(["101"]))
    decide("fresh")
    let release: ReturnType<typeof setTimeout> | undefined
    markEntriesRead.mockImplementationOnce(async () => {
      competing.exec("BEGIN IMMEDIATE")
      release = setTimeout(() => competing.exec("ROLLBACK"), 120)
    })
    try {
      expect(await run(["102"])).toEqual({ synced: 1 })
      expect(await run(["102"])).toBeNull()
      expect(markEntriesRead).toHaveBeenCalledOnce()
      expect(outbox.alreadySent("owner", "102")).toBe(true)
    } finally {
      clearTimeout(release)
    }
  })

  it("恢复待发的汇总回执，仅首次入组的未读成员入队，重叠规则按原文同步一次", async () => {
    const { db, outbox, run, decide, markEntriesRead, signal } = fixture()
    outbox.activate("owner", () => new Set())
    // 重启后保留已经成功的回执；旧待发仍须属于当前汇总才能发送。
    db.exec(`INSERT INTO hidden_read_outbox(owner_id,source_key,item_id,reason,done) VALUES
      ('owner','feed/a','101','roundup',1),('owner','feed/a','102','roundup',0),('owner','feed/a','103','roundup',0);`)
    new HiddenReadOutbox(db)
    db.exec(`INSERT INTO content_roundup_confirmed VALUES
      ('owner','feed/a','101',0),('owner','inbox/b','104',0),('owner','x_search/c','105',1)`)
    decide("fresh")
    expect(outbox.pending("owner", 0).map(({ id, reason }) => [id, reason])).toEqual([
      ["102", "roundup"],
      ["103", "roundup"],
      ["104", "roundup"],
      ["102", "dedupe"],
    ])
    // 103 已退出汇总，102 同时命中两条规则，104 是本次新增的成员。
    expect(await run(["102", "104"])).toEqual({ synced: 2 })
    expect(markEntriesRead.mock.calls).toEqual([
      [["102"], false, signal],
      [["104"], true, signal],
    ])
    expect(await run(["102", "104"])).toBeNull()
    expect(
      db
        .prepare(
          "SELECT item_id,done FROM hidden_read_outbox WHERE reason='roundup' ORDER BY item_id",
        )
        .all(),
    ).toEqual([
      { item_id: "101", done: 1 },
      { item_id: "102", done: 1 },
      { item_id: "104", done: 1 },
    ])
  })

  it("新加入汇总的原文即使曾被其他规则隐藏也会标读，历史成员不补标", async () => {
    const { db, outbox, run, markEntriesRead, signal } = fixture()
    db.exec("INSERT INTO content_roundup_confirmed VALUES('owner','feed/a','101',0)")
    outbox.activate("owner", () => new Set(["101", "103"]))
    new HiddenReadOutbox(db)
    expect(outbox.pending("owner", 0)).toEqual([])
    // 101 是启动前的成员，103 这次才加入真实的汇总。
    db.exec("INSERT INTO content_roundup_confirmed VALUES('owner','feed/a','103',0)")
    expect(await run(["101", "103"])).toEqual({ synced: 1 })
    expect(markEntriesRead.mock.calls).toEqual([[["103"], false, signal]])
  })

  it("安装不补标历史；只批量更新本轮真正隐藏的官方未读，区分 RSS 与邮箱", async () => {
    const { db, decide, outbox, run, session, signal, markEntriesRead } = fixture()
    expect(await run(["101"])).toBeNull()
    expect(session).not.toHaveBeenCalled()
    // 模拟旧后台收尾时已经生效的关系，此刻依然没有跨端发送。
    db.exec(
      "INSERT INTO content_dedupe_pairs(owner_id,pair_key,hide_seq,duplicate) VALUES('owner','handoff',3,0)",
    )
    decide("handoff")
    expect(await run(["103"])).toBeNull()
    expect(
      outbox.activate("owner", () => {
        // 实际角色投影在事务内会失去规则缓存，首次启动不能边持写锁边计算。
        expect(db.isTransaction).toBe(false)
        return new Set(["101", "103"])
      }),
    ).toEqual({ historicalExcluded: 2 })
    expect(
      outbox.activate("owner", () => {
        throw new Error("不可重建基线")
      }),
    ).toBeNull()
    for (const key of ["fresh", "unapplied", "inbox", "virtual"]) decide(key)
    // 旧成员随综述更新保留读态；新成员若已手动恢复，也不能因为入队而标读。
    db.exec(`INSERT INTO content_story_revisions VALUES('owner','cts_b',2,
      '{"sources":[{"sourceKey":"feed/a","id":"101"},{"sourceKey":"feed/a","id":"102"},{"sourceKey":"feed/a","id":"103"}]}');`)
    // 同一旧原文换重复代表、加入新综述，仍属于上线前已隐藏的范围。
    db.exec(`INSERT INTO content_dedupe_pairs(owner_id,pair_key,hide_seq,duplicate) VALUES('owner','new-representative',1,0);
      INSERT INTO content_story_revisions VALUES('owner','cts_new',1,
      '{"sources":[{"sourceKey":"feed/a","id":"101"},{"sourceKey":"feed/a","id":"103"}]}');`)
    decide("new-representative")
    expect(await run(["101", "102", "103", "104", "105"])).toEqual({ synced: 2 })
    expect(markEntriesRead.mock.calls).toEqual([
      [["102"], false, signal],
      [["104"], true, signal],
    ])
    expect(await run(["101", "102", "104"])).toBeNull()
    expect(markEntriesRead).toHaveBeenCalledTimes(2)
  })

  it("综述部分引用期间不排队，后续首次完整覆盖时才进入已读同步", () => {
    const { db, outbox } = fixture()
    outbox.activate("owner", () => new Set(["101"]))
    const revision = db.prepare(
      "INSERT INTO content_story_revisions VALUES('owner','cts_coverage',?,?)",
    )
    const sources = ["102", "103"].map((id) => ({ id, sourceKey: "feed/a" }))
    revision.run(1, JSON.stringify({ sources, coveredSourceIds: ["102"] }))
    expect(outbox.pending("owner", 0).map(({ id }) => id)).toEqual(["102"])
    revision.run(2, JSON.stringify({ sources, coveredSourceIds: ["102", "103"] }))
    expect(outbox.pending("owner", 0).map(({ id }) => id)).toEqual(["102", "103"])
  })

  it("首次排除名单计算期间另一个连接写入时，拒绝过期快照并重新核对", () => {
    const directory = mkdtempSync(join(tmpdir(), "hidden-read-race-"))
    temporaryDirectories.push(directory)
    const path = join(directory, "race.sqlite")
    const { outbox, decide } = fixture(path)
    const web = new DatabaseSync(path)
    connections.push(web)
    expect(
      outbox.activate("owner", () => {
        web.exec("UPDATE content_dedupe_pairs SET duplicate=1 WHERE pair_key='fresh'")
        return new Set(["101"])
      }),
    ).toBeNull()
    expect(outbox.isActive("owner")).toBe(false)
    expect(outbox.pending("owner", 0)).toEqual([])
    expect(outbox.activate("owner", () => new Set(["101", "102"]))).toEqual({
      historicalExcluded: 2,
    })
    expect(outbox.isActive("owner")).toBe(true)
    web.exec(
      "INSERT INTO content_dedupe_pairs(owner_id,pair_key,hide_seq,duplicate) VALUES('owner','new-representative',2,0)",
    )
    decide("new-representative")
    expect(outbox.pending("owner", 0)).toEqual([])
  })

  it("同账号校验失败会退避，暂停与认证期间恢复原文时都不提交", async () => {
    const { decide, run, session, markEntriesRead, outbox } = fixture()
    outbox.activate("owner", () => new Set(["101"]))
    decide("fresh")
    expect(await run(["102"], 0, false)).toBeNull()
    expect(session).not.toHaveBeenCalled()
    session.mockResolvedValueOnce({ ownerId: "other", expiresAt: null })
    expect(await run(["102"])).toEqual({ synced: 0, deferred: true })
    expect(await run(["102"], 29_000)).toBeNull()
    expect(markEntriesRead).not.toHaveBeenCalled()
    let stillHidden = true
    session.mockImplementationOnce(async () => {
      stillHidden = false
      return { ownerId: "owner", expiresAt: null }
    })
    await syncNewHiddenReads({
      ownerId: () => "owner",
      outbox,
      allowed: () => true,
      hidden: () => () => stillHidden,
      reader: async () => ({ session, markEntriesRead }),
      signal: new AbortController().signal,
      now: () => 30_000,
    })
    expect(markEntriesRead).not.toHaveBeenCalled()
    expect(outbox.pending("owner", 30_000)).toEqual([])
  })
})

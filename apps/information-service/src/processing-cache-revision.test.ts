import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { Worker } from "node:worker_threads"

import { join } from "pathe"
import { expect, it } from "vitest"

import { installReadRevision, readRevision } from "./processing-cache-revision"

it("业务写入跨连接失效，快照访问与无变化更新不失效", () => {
  const directory = mkdtempSync(join(tmpdir(), "read-revision-"))
  const first = new DatabaseSync(join(directory, "db.sqlite"))
  const second = new DatabaseSync(join(directory, "db.sqlite"))
  try {
    first.exec(`CREATE TABLE entries(id TEXT PRIMARY KEY,body TEXT);
      CREATE TABLE story_material_withdrawals(input_seq INTEGER PRIMARY KEY);
      CREATE TABLE generated_reader_snapshots(id TEXT PRIMARY KEY,accessed_at TEXT);
      CREATE TABLE generated_reader_snapshot_members(id TEXT PRIMARY KEY,body TEXT);
      CREATE TABLE processing_reading_snapshots(id TEXT PRIMARY KEY);
      CREATE TABLE processing_role_projection(id TEXT PRIMARY KEY);
      CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);`)
    installReadRevision(first)
    const initial = readRevision(first, "owner")
    // 网页与执行器打开同一库，重复安装不能改变已有连接的阅读版本。
    installReadRevision(second)
    expect(readRevision(first, "owner")).toBe(initial)
    first.exec(
      "INSERT INTO generated_reader_snapshots VALUES('x','1'); UPDATE generated_reader_snapshots SET accessed_at='2'; INSERT INTO generated_reader_snapshot_members VALUES('x','body'); INSERT INTO processing_reading_snapshots VALUES('x'); INSERT INTO processing_role_projection VALUES('x'); INSERT INTO metadata VALUES('internal','1')",
    )
    expect(readRevision(first, "owner")).toBe(initial)
    second.exec("INSERT INTO entries VALUES('one','original')")
    const inserted = readRevision(first, "owner")
    expect(inserted).not.toBe(initial)
    second.exec("UPDATE entries SET body='original' WHERE id='one'")
    expect(readRevision(first, "owner")).toBe(inserted)
    second.exec("UPDATE entries SET body='changed' WHERE id='one'")
    const updated = readRevision(first, "owner")
    expect(updated).not.toBe(inserted)
    second.exec("INSERT INTO story_material_withdrawals VALUES(1)")
    expect(readRevision(first, "owner")).not.toBe(updated)
    const beforeMetadata = readRevision(first, "owner")
    first.exec("INSERT INTO metadata VALUES('source_inventory_known','1')")
    expect(readRevision(first, "owner")).not.toBe(beforeMetadata)
    expect(readRevision(first, "another")).not.toBe(readRevision(first, "owner"))
  } finally {
    second.close()
    first.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("事务回滚后缓存键恢复，两个事务的相同修订值不能共享未提交缓存", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY,body TEXT)")
    installReadRevision(db)
    const before = readRevision(db, "owner")
    db.exec("BEGIN; INSERT INTO entries VALUES('a','first')")
    const uncommitted = readRevision(db, "owner")
    expect(readRevision(db, "owner")).not.toBe(uncommitted)
    db.exec("ROLLBACK")
    expect(readRevision(db, "owner")).toBe(before)
    db.exec("BEGIN; INSERT INTO entries VALUES('b','second')")
    expect(readRevision(db, "owner")).not.toBe(uncommitted)
    db.exec("COMMIT")
    expect(readRevision(db, "owner")).not.toBe(before)
  } finally {
    db.close()
  }
})

it("旧库未安装时使用保守回退，并在安装后跟踪业务变化", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY)")
    const before = readRevision(db, null)
    db.exec("INSERT INTO entries VALUES('a')")
    expect(readRevision(db, null)).not.toBe(before)
    installReadRevision(db)
    const installed = readRevision(db, null)
    db.exec("INSERT INTO entries VALUES('b')")
    expect(readRevision(db, null)).not.toBe(installed)
  } finally {
    db.close()
  }
})

it("表结构扩展后只更新受影响的触发器，新增字段的实际变化仍使缓存失效", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY); INSERT INTO entries VALUES('a')")
    installReadRevision(db)
    db.exec("ALTER TABLE entries ADD COLUMN title TEXT")
    installReadRevision(db)
    const before = readRevision(db, "owner")
    db.exec("UPDATE entries SET title='新标题'")
    expect(readRevision(db, "owner")).not.toBe(before)
    const updated = readRevision(db, "owner")
    installReadRevision(db)
    expect(readRevision(db, "owner")).toBe(updated)
  } finally {
    db.close()
  }
})

it("执行器持锁时网页可复用已安装的触发器，首次迁移则等待写入完成", async () => {
  const directory = mkdtempSync(join(tmpdir(), "read-revision-lock-"))
  const path = join(directory, "db.sqlite")
  const web = new DatabaseSync(path, { timeout: 3_000 })
  const writer = new DatabaseSync(path)
  let worker: Worker | undefined
  try {
    web.exec("PRAGMA journal_mode=WAL; CREATE TABLE entries(id INTEGER PRIMARY KEY)")
    installReadRevision(web)
    writer.exec("BEGIN IMMEDIATE; INSERT INTO entries VALUES(1)")
    // 业务正在写入时，已有阅读版本的启动检查只读取已提交状态。
    const previous = readRevision(web, "owner")
    installReadRevision(web)
    expect(readRevision(web, "owner")).toBe(previous)
    writer.exec("COMMIT")
    expect(readRevision(web, "owner")).not.toBe(previous)

    web.exec("ALTER TABLE entries ADD COLUMN title TEXT")
    worker = new Worker(
      `const {parentPort, workerData} = require("node:worker_threads");
       const {DatabaseSync} = require("node:sqlite");
       const db = new DatabaseSync(workerData);
       db.exec("BEGIN IMMEDIATE; UPDATE entries SET title='old'");
       parentPort.postMessage("locked");
       setTimeout(() => { db.exec("COMMIT"); db.close() }, 100);`,
      { eval: true, workerData: path },
    )
    const finished = once(worker, "exit")
    await once(worker, "message")
    installReadRevision(web)
    await finished
    const upgraded = readRevision(web, "owner")
    web.exec("UPDATE entries SET title='new'")
    expect(readRevision(web, "owner")).not.toBe(upgraded)
  } finally {
    await worker?.terminate()
    writer.close()
    web.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

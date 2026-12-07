import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { expect, it, vi } from "vitest"

import type { ContentAutomationPolicy } from "./content-automation-policy"
import { ContentDedupeStore } from "./content-dedupe"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"

const publishedAt = "2026-12-06T00:00:00.000Z"
const now = Date.parse("2026-12-07T00:00:00.000Z")
const article = (id: string): ContentTagEntry => ({
  id,
  sourceKey: "feed/news",
  title: "两份报道使用同一条完整新闻标题",
  url: `https://example.test/${id}`,
  description: "",
  publishedAt,
  read: false,
})

function withConcurrentWriter(
  test: (db: DatabaseSync, policy: ContentAutomationPolicy, write: () => void) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "folo-content-sqlite-"))
  const path = join(dir, "content.sqlite")
  const db = new DatabaseSync(path, { timeout: 0 })
  const other = new DatabaseSync(path, { timeout: 0 })
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE concurrent_writes (value INTEGER)")
    const write = vi.fn(() => {
      // 模拟旧调度或网页在本轮读到资格后，由另一个连接提交写入。
      try {
        other.exec("INSERT INTO concurrent_writes VALUES (1)")
      } catch (error) {
        if (!(error instanceof Error) || !("errcode" in error) || error.errcode !== 5) throw error
      }
    })
    test(
      db,
      {
        version: () => "1",
        allows: () => true,
        allowsPair: () => true,
        allowsGroup: () => false,
        allowsPublishedGroup: () => false,
        canHide: () => false,
      },
      write,
    )
    expect(write).toHaveBeenCalled()
    expect(other.prepare("SELECT COUNT(*) AS size FROM concurrent_writes").get()?.size).toBe(0)
    other.exec("INSERT INTO concurrent_writes VALUES (2)")
  } finally {
    other.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

it("同标题去重在另一个连接写入时仍可提交候选和队列进度", () => {
  withConcurrentWriter((db, policy, write) => {
    const tags = new ContentTagStore(db, () => "owner")
    let planning = true
    const dedupe = new ContentDedupeStore(db, () => "owner", undefined, {
      ...policy,
      allowsPair: () => {
        if (planning) write()
        return true
      },
    })
    tags.enqueue([article("a"), article("b")], now)
    expect(dedupe.plan(now)).toBe(1)
    planning = false
    expect(dedupe.plan(now)).toBe(0)
    expect(db.prepare("SELECT COUNT(*) AS size FROM content_dedupe_queue").get()?.size).toBe(0)
    expect(dedupe.claim(now)).toHaveLength(1)
  })
})

it.each(["prefetch", "enqueue"])("保留标签入队进度和库存边界：%s", (path) => {
  withConcurrentWriter((db, policy, write) => {
    const allowsTagging = vi
      .fn(() => true)
      .mockImplementationOnce(() => {
        write()
        return true
      })
    const tags = new ContentTagStore(db, () => "owner", { ...policy, allowsTagging })
    const input = { ...article("a"), content: null }
    if (path === "prefetch")
      expect(tags.prefetchUnread([input], now)).toEqual({ checked: 1, queued: 1 })
    else expect(tags.enqueue([input], now)[0]?.status).toBe("pending")
    expect(tags.claim(now).map(({ entry }) => entry.id)).toEqual(["a"])
  })
})

it("标签波次发布时其他连接不能使已完成的模型结果回滚", () => {
  withConcurrentWriter((db, policy, write) => {
    const allowsTagging = vi.fn(() => true)
    const tags = new ContentTagStore(db, () => "owner", { ...policy, allowsTagging })
    const articles = [article("a"), article("b")]
    tags.enqueue(articles, now)
    const jobs = tags.claim(now)
    expect(jobs).toHaveLength(2)
    allowsTagging.mockImplementationOnce(() => {
      write()
      return true
    })
    tags.finishWave(jobs.map((job) => ({ job, labels: [{ id: null, name: "新闻标签" }] })))
    expect(tags.query(articles).map(({ status }) => status)).toEqual(["ready", "ready"])
  })
})

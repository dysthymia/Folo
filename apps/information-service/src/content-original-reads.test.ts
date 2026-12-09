import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ContentReadSync } from "./content-original-reads"
import { ContentTagStore } from "./content-tags"

const now = Date.parse("2026-12-02T03:00:00Z")
const signal = new AbortController().signal
const connections: DatabaseSync[] = []
afterEach(() => connections.splice(0).forEach((db) => db.close()))
function fixture() {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner = "one"
  const tags = new ContentTagStore(db, () => owner)
  const add = (id: string, sourceKey = "feed/a", read = false) => {
    const entry = {
      id,
      sourceKey,
      title: `主题${id}`,
      description: null,
      url: null,
      read,
      publishedAt: "2026-11-12T03:00:00Z",
    }
    tags.enqueue([entry], now)
    for (const job of tags.claim(now)) tags.finish(job, [{ id: null, name: "相关事件" }])
    return entry
  }
  const states = () =>
    db
      .prepare(
        `SELECT i.read_state,json_type(i.payload,'$.read') AS json,m.read_state AS member
    FROM content_tag_items i JOIN content_tag_members m USING(owner_id,source_key,item_id)
    WHERE i.owner_id=? ORDER BY i.source_key,i.item_id`,
      )
      .all(owner)
  return {
    db,
    tags,
    add,
    states,
    reads: tags.originalReads,
    owner: () => owner,
    switchOwner: (next: string) => {
      owner = next
    },
  }
}
const delta = (
  cursor: number,
  changes: { syncId: number; ids: string[]; read: boolean; inbox: boolean }[] = [],
) => ({ cursor, changes, reset: false, more: false })

describe("原文读态校准", () => {
  it("按账号和条目标识定位读态，不扫描同账号全部已核实条目", () => {
    const { db, reads } = fixture()
    const prepare = vi.spyOn(db, "prepare")
    reads.known("one", "feed/a", "101")
    const [query] = prepare.mock.calls[0]!
    prepare.mockRestore()
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("one", "101", 0)
    expect(plan.map((row) => row.detail)).toContainEqual(
      expect.stringContaining("content_read_identity (owner_id=? AND item_id=?)"),
    )
  })

  it("按官方列表修复历史，再应用跨端已读与改回未读；过期前台和在途列表都不能覆盖", async () => {
    const { add, states, reads, tags, owner, switchOwner } = fixture()
    const feed = add("101"),
      list = add("101", "list/l")
    add("101", "inbox/i")
    add("102")
    const reader = {
      session: vi.fn(async () => ({ ownerId: "one", expiresAt: null })),
      readSyncHead: vi.fn(async () => 10),
      readChanges: vi.fn(async () => delta(10)),
      originalReadPage: vi.fn(async ({ sourceKey }: { sourceKey: string }) =>
        sourceKey === "inbox/i"
          ? [{ id: "101", read: false }]
          : [
              { id: "101", read: true },
              { id: "102", read: false },
            ],
      ),
    }
    const sync = new ContentReadSync(reads, owner, async () => reader)
    await sync.run(signal, now)
    expect(states().map((r) => [r.read_state, r.json, r.member])).toEqual([
      [1, "true", 1],
      [0, "false", 0],
      [0, "false", 0],
      [1, "true", 1],
    ])
    tags.enqueue([feed, list], now + 1)
    expect(reads.known("one", "feed/a", "101")).toBe(true)
    reader.readChanges.mockResolvedValueOnce(
      delta(12, [
        { syncId: 11, ids: ["102"], read: true, inbox: false },
        { syncId: 12, ids: ["101"], read: false, inbox: false },
      ]),
    )
    await sync.run(signal, now + 20_000)
    reads.transaction(() => reads.apply("one", false, [{ id: "101", read: true }], 10, now))
    expect(states().map((r) => r.read_state)).toEqual([0, 1, 0, 0])
    expect(reads.cursor("one")).toBe(12)
    switchOwner("two")
    add("101")
    expect(reads.known("two", "feed/a", "101")).toBeUndefined()
    await sync.run(signal, now + 40_000)
    expect(reads.cursor("two")).toBeNull()
  })

  it("缺失原文保留未知，失败的来源允许重试，游标过期后从新锚点重建", async () => {
    const { add, reads, owner, db } = fixture()
    add("201")
    add("202", "feed/b")
    const reader = {
      session: async () => ({ ownerId: "one", expiresAt: null }),
      readSyncHead: vi.fn(async () => 30),
      readChanges: vi.fn(async () => delta(30)),
      originalReadPage: vi.fn(async ({ sourceKey }: { sourceKey: string }) => {
        if (sourceKey === "feed/b") throw new Error("network")
        return [] as { id: string; read: boolean }[]
      }),
    }
    const sync = new ContentReadSync(reads, owner, async () => reader)
    await sync.run(signal, now)
    expect(reads.known("one", "feed/a", "201")).toBeNull()
    expect(reads.known("one", "feed/b", "202")).toBeUndefined()
    reader.readChanges.mockResolvedValueOnce({ ...delta(40), reset: true })
    reader.readSyncHead.mockResolvedValueOnce(40)
    await sync.run(signal, now + 65_000)
    expect(reads.cursor("one")).toBe(40)
    expect(db.prepare("SELECT DISTINCT checked_at FROM content_read_checks").all()).toEqual([
      { checked_at: -1 },
    ])
    reader.readChanges.mockResolvedValueOnce(delta(40))
    reader.originalReadPage.mockResolvedValue([
      { id: "201", read: true },
      { id: "202", read: false },
    ])
    await sync.run(signal, now + 66_000)
    expect(reads.known("one", "feed/a", "201")).toBe(true)
    expect(reads.known("one", "feed/b", "202")).toBe(false)
  })

  it("迟到回执不能覆盖较新的人工恢复，失败事务也不能提前推进游标", () => {
    const { add, reads, tags, db } = fixture()
    add("301", "feed/a", true)
    expect(db.prepare("SELECT status FROM content_tag_items").get()?.status).toBe("missing")
    reads.transaction(() => reads.apply("one", false, [{ id: "301", read: false }], 52, now))
    expect(tags.claim(now)).toHaveLength(1)
    reads.transaction(() => reads.apply("one", false, [{ id: "301", read: true }], 51, now + 10))
    expect(reads.known("one", "feed/a", "301")).toBe(false)
    expect(() =>
      reads.transaction(() => {
        reads.setCursor("one", 60)
        reads.apply("one", false, [{ id: "301", read: true }], 60, now + 10)
        throw new Error("interrupted")
      }),
    ).toThrow("interrupted")
    expect(reads.cursor("one")).toBeNull()
    expect(reads.known("one", "feed/a", "301")).toBe(false)
  })
})

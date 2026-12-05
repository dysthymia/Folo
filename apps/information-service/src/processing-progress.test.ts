import type { DatabaseSync } from "node:sqlite"

import { expect, it } from "vitest"

import { progressScope, progressTargets } from "./processing-progress"
import { Store } from "./store"
it("progress projection preserves old Store.entry official null/read/missing semantics and material versions", () => {
  const s = new Store(":memory:")
  s.bindOwner("owner")
  try {
    const db = (s as unknown as { db: DatabaseSync }).db
    const publishedAt = "2026-12-01T00:00:00Z"
    const make = (id: string, read: boolean | null, sourceKey = "feed/a") => ({
      id,
      sourceKey,
      publishedAt,
      read,
      title: "Fixture",
      url: null,
      content: "text",
      description: null,
    })
    const entries = [
      make("101", false),
      make("102", false),
      make("103", true),
      make("104", null),
      make("105", false, "inbox/a"),
      make("101", false, "list/a"),
      make("101", false, "inbox/a"),
    ]
    for (const e of entries) {
      s.saveEntry(e)
      s.contentTags.enqueue([e], Date.now())
      db.prepare(
        "UPDATE processing_inputs SET status='pending' WHERE source_key=? AND item_id=?",
      ).run(e.sourceKey, e.id)
    }
    // official known true/null override cached false; official null is not 'unknown official row'.
    db.prepare(
      "UPDATE content_read_checks SET checked_at=1,sync_id=2 WHERE source_key='feed/a' AND item_id IN ('101','102')",
    ).run()
    db.prepare(
      "UPDATE content_tag_items SET read_state=1 WHERE source_key='feed/a' AND item_id='101'",
    ).run()
    db.prepare("UPDATE content_tag_items SET read_state=NULL WHERE item_id='102'").run()
    db.prepare("DELETE FROM entries WHERE id='103'").run()
    const first = s.automation.current("feed/a", "101")!
    s.processingState.setMaterial(first, "missing")
    const scope = {
      sourceKeys: ["feed/a", "list/a", "inbox/a"],
      historySince: "2026-11-30T00:00:00Z",
      cutoffAt: "2026-12-02T00:00:00Z",
    }
    const expected = s.automation.processingInputs(scope).map((input) => ({
      sourceKey: input.sourceKey,
      itemId: input.itemId,
      status: input.status,
      read: s.entry(input.sourceKey, input.itemId)?.read ?? null,
      material: s.processingState.material(input),
    }))
    expect(expected.length).toBe(7)
    expect(progressScope(db, "owner", scope)).toEqual(expected)
    expect(progressTargets(db, "owner", expected)).toEqual(expected)
    expect(progressScope(db, "owner", { ...scope, targets: [expected[0]!, expected[4]!] })).toEqual(
      [expected[0], expected[4]],
    )
    // 精确批次仍按队列顺序输出，重复目标不重复计数，来源和时间范围照常生效。
    expect(
      progressScope(db, "owner", {
        ...scope,
        targets: [expected[4]!, expected[0]!, expected[4]!],
      }),
    ).toEqual([expected[0], expected[4]])
    expect(
      progressScope(db, "owner", {
        ...scope,
        sourceKeys: ["feed/a"],
        targets: [expected[0]!, expected[4]!],
      }),
    ).toEqual([expected[0]])
    expect(
      progressScope(db, "owner", {
        ...scope,
        cutoffAt: "2026-11-30T12:00:00Z",
        targets: [expected[0]!],
      }),
    ).toEqual([])
    expect(progressScope(db, "owner", { ...scope, targets: [] })).toEqual([])
    expect(progressTargets(db, "owner", [{ sourceKey: "feed/a", itemId: "not-found" }])).toEqual([])
  } finally {
    s.close()
  }
})

it("diagnostic benchmark: 3,008 fixture inputs produce the same progress with two statements", () => {
  const s = new Store(":memory:")
  s.bindOwner("owner")
  try {
    const db = (s as unknown as { db: DatabaseSync }).db
    const N = 3008,
      publishedAt = "2026-12-01T00:00:00Z",
      scope = {
        sourceKeys: ["feed/a"],
        historySince: "2026-11-30T00:00:00Z",
        cutoffAt: "2026-12-02T00:00:00Z",
      }
    const e = db.prepare("INSERT INTO entries VALUES(?,?,?)")
    const p = db.prepare(
      "INSERT INTO processing_inputs(source_key,item_id,content_version,body,received_at,status,current) VALUES(?,?,?,?,?,'pending',1)",
    )
    db.exec("BEGIN")
    for (let i = 0; i < N; i++) {
      const itemId = String(1000 + i),
        body = JSON.stringify({
          id: itemId,
          sourceKey: "feed/a",
          publishedAt,
          read: false,
          title: "Fixture",
          content: "synthetic ".repeat(1000),
          description: null,
        })
      e.run("feed/a", itemId, body)
      p.run("feed/a", itemId, "v", body, publishedAt)
    }
    db.exec("COMMIT")
    const time = performance.now()
    const oldTargets = s.automation
      .processingInputs(scope)
      .filter((input) => s.entry(input.sourceKey, input.itemId)?.read !== true)
    const old = oldTargets.map((target) => {
      const i = s.automation.current(target.sourceKey, target.itemId)!
      const first = s.entry(i.sourceKey, i.itemId)?.read ?? null
      const second = s.entry(i.sourceKey, i.itemId)?.read ?? null
      return {
        sourceKey: i.sourceKey,
        itemId: i.itemId,
        status: i.status,
        read: first === true ? true : second,
        material: s.processingState.material(i),
      }
    })
    const oldMS = performance.now() - time
    const t = performance.now()
    const newTargets = progressScope(db, "owner", scope).filter((x) => x.read !== true)
    const next = progressTargets(db, "owner", newTargets)
    const newMS = performance.now() - t
    expect(next).toEqual(old)
    console.log(
      JSON.stringify({ N, oldMS, newMS, oldStatementCalls: 1 + N * 8, newStatementCalls: 2 }),
    )
  } finally {
    s.close()
  }
})

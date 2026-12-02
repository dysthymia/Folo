import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it } from "vitest"

import type { ContentAutomationPolicy } from "./content-automation-policy"
import { ContentTagStore } from "./content-tags"

const connections: DatabaseSync[] = []
afterEach(() => connections.splice(0).forEach((db) => db.close()))
const now = Date.parse("2026-11-17T00:00:00Z")
// 可变规则验证在途撤权、缓存复用和已保存库存重启，不请求真实模型。
function fixture() {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  const state = { enabled: true, direct: true, internal: true, revision: 1 }
  const policy: ContentAutomationPolicy = {
    version: () => JSON.stringify(state),
    queueVersion: () => JSON.stringify(state),
    allows: () => state.enabled && state.direct,
    allowsPublished: () => state.direct,
    allowsTagging: () => state.enabled && (state.direct || state.internal),
    allowsPair: () => false,
    allowsGroup: () => false,
    allowsPublishedGroup: () => false,
    canHide: () => false,
  }
  const tags = new ContentTagStore(db, () => "owner", policy)
  const entry = {
    id: "one",
    sourceKey: "feed/news",
    title: "明确事件",
    url: null,
    read: false,
    publishedAt: new Date(now).toISOString(),
    description: null,
  }
  return { db, state, tags, entry }
}
describe("标签规则门禁与成本", () => {
  it("当前规则排除不会排队，范围重新允许后可激活原库存", () => {
    const { state, tags, entry } = fixture()
    state.direct = false
    state.internal = false
    expect(tags.enqueue([entry], now)[0]!.status).toBe("excluded")
    expect(tags.claim(now)).toEqual([])
    state.direct = true
    state.revision++
    expect(tags.claim(now)).toHaveLength(1)
  })
  it("综述内部标签可以生成，但不越过独立标签显示条件", () => {
    const { state, tags, entry } = fixture()
    state.direct = false
    tags.enqueue([entry], now)
    const job = tags.claim(now)[0]!
    expect(job).toBeDefined()
    tags.finish(job, [{ id: null, name: "主体发布产品" }])
    expect(tags.query([entry])[0]).toMatchObject({ status: "excluded", labels: [] })
    state.direct = true
    state.revision++
    expect(tags.query([entry])[0]).toMatchObject({
      status: "ready",
      labels: [{ name: "主体发布产品" }],
    })
    expect(tags.claim(now)).toEqual([])
  })
  it("暂停中的已付费结果只缓存，恢复后不领取第二个模型任务", () => {
    const { db, state, tags, entry } = fixture()
    tags.enqueue([entry], now)
    const job = tags.claim(now)[0]!
    state.enabled = false
    state.revision++
    tags.finish(job, [{ id: null, name: "主体发布产品" }])
    expect(db.prepare("SELECT status FROM content_tag_items").get()?.status).toBe("missing")
    state.enabled = true
    state.revision++
    expect(tags.claim(now)).toEqual([])
    expect(tags.query([entry])[0]).toMatchObject({
      status: "ready",
      labels: [{ name: "主体发布产品" }],
    })
  })
})

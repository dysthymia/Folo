import { randomUUID } from "node:crypto"

import { afterEach, expect, it } from "vitest"

import { processingApi } from "./processing-api"
import { Store } from "./store"

const stores: Store[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

it("标签单独排队，不创建旧规则批次、单篇决定或修改文章读态", () => {
  const store = new Store(":memory:")
  stores.push(store)
  store.bindOwner("owner")
  store.replaceSources([
    {
      key: "feed/new-source",
      kind: "feed",
      id: "new-source",
      title: "来源",
      view: 0,
      category: null,
    },
  ])
  const draft = store.automation.draft()
  const saved = store.automation.saveDraft(
    {
      ...draft.config,
      formatVersion: 5,
      rules: [
        {
          id: "tags",
          ownerId: "owner",
          name: "事件标签",
          enabled: true,
          order: 0,
          version: 1,
          executionLocation: "processing_service",
          when: { all: true },
          actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
        },
      ],
    },
    draft.revision,
  )
  store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
  store.schedule.save(
    {
      scope: { mode: "rules" },
      sourceKeys: [],
      historySince: "2020-01-01T00:00:00Z",
      timeZone: "UTC",
      enabled: true,
    },
    0,
  )
  const result = processingApi(store, "POST", "/processing/content-tags/query", {
    entries: [
      {
        id: "old",
        sourceKey: "feed/new-source",
        title: "OpenRouter 工具调用成本比较",
        url: "https://example.com/one",
        read: false,
        publishedAt: "2020-01-01T00:00:00Z",
        description: "MCP、CLI 与 Skills 的成本对比",
        content: null,
      },
    ],
  })
  expect(result).toMatchObject({ entries: [{ id: "old", status: "pending", labels: [] }] })
  expect(store.schedule.pendingTriggers()).toHaveLength(0)
  expect(store.automation.inputs()).toHaveLength(0)
  expect(store.processingState.publishedPointers()).toHaveLength(0)
  expect(store.entry("feed/new-source", "old")).toBeNull()
})

it("未登录和非原文来源不能提交标签任务", () => {
  const store = new Store(":memory:")
  stores.push(store)
  expect(() =>
    processingApi(store, "POST", "/processing/content-tags/query", { entries: [] }),
  ).toThrow("owner_required")
  store.bindOwner("owner")
  expect(() =>
    processingApi(store, "POST", "/processing/content-tags/query", {
      entries: [
        {
          id: "one",
          sourceKey: "generated:story",
          title: "旧综述",
          url: null,
          read: false,
          publishedAt: "2020-01-01T00:00:00Z",
          description: null,
        },
      ],
    }),
  ).toThrow()
})

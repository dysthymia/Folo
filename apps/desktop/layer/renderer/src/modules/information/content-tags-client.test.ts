import type { EntryModel } from "@follow/store/entry/types"
import { describe, expect, it, vi } from "vitest"

import { contentTagInput } from "./content-tags-client"

// 只验证官方数据到请求合同的映射，不启动数据库和账号会话。
vi.mock("@follow/store/entry/store", () => ({ useEntryStore: vi.fn() }))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: vi.fn() }))
vi.mock("./processing-reader-client", () => ({ readingRequest: vi.fn() }))
vi.mock("~/modules/ai-chat/local-provider", () => ({ isLocalFoloHost: vi.fn() }))

const entry = (extra: Partial<EntryModel> = {}): EntryModel => ({
  id: "entry",
  guid: "guid",
  feedId: "feed-id",
  title: "真实标题",
  content: "真实正文",
  description: "真实摘要",
  publishedAt: new Date("2020-01-01"),
  insertedAt: new Date(),
  ...extra,
})

describe("contentTagInput", () => {
  it("正文片段保持轻量，尾部或附件变化只更新独立的完整材料版本", () => {
    const original = entry({
      title: "题".repeat(600),
      description: "摘".repeat(1200),
      content: `${"文".repeat(5000)}旧尾部`,
    })
    const input = contentTagInput(original)
    expect(input?.title).toHaveLength(500)
    expect(input?.description).toHaveLength(1000)
    expect(input?.content).toHaveLength(5000)
    const changed = contentTagInput({ ...original, content: `${"文".repeat(5000)}新尾部` })
    expect(changed?.content).toEqual(input?.content)
    expect(changed?.materialVersion).not.toEqual(input?.materialVersion)
    expect(contentTagInput(entry({ content: undefined }))?.content).toBeNull()
  })
  it("使用官方来源、内容和时间，unknown读态保留null，旧未读没有时间过滤", () => {
    const input = contentTagInput(entry())
    expect(input).toMatchObject({
      sourceKey: "feed/feed-id",
      read: null,
      title: "真实标题",
      description: "真实摘要",
      content: "真实正文",
      publishedAt: "2020-01-01T00:00:00.000Z",
    })
    expect(contentTagInput(entry({ read: false }))?.read).toBe(false)
    expect(contentTagInput(entry({ read: true }))?.read).toBe(true)
  })

  it("inbox使用handle，来源缺失不猜测", () => {
    expect(contentTagInput(entry({ inboxHandle: "mail" }))?.sourceKey).toBe("inbox/mail")
    expect(contentTagInput(entry({ feedId: null }))).toBeNull()
    expect(contentTagInput(undefined)).toBeNull()
  })
})

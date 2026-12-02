import { beforeEach, describe, expect, it, vi } from "vitest"

import { duplicateGroupCacheKey } from "./processing-duplicates-cache"
import { loadDuplicateGroup, restoreContentDuplicate } from "./processing-duplicates-client"

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("~/modules/information/processing-reader-client", () => ({ readingRequest: mocks.request }))
vi.mock("~/modules/information/processing-role-client", () => ({
  processingEntryRolesResponseSchema: {},
}))

beforeEach(() => vi.clearAllMocks())
describe("内容标签去重接口隔离", () => {
  it("独立编号的首屏、分页与恢复均走新端点，旧引擎保持原端点", () => {
    const signal = new AbortController().signal
    const page = { offset: 20, expectedFingerprint: "a".repeat(64) }
    loadDuplicateGroup(3, signal, undefined, "content-tags")
    expect(mocks.request).toHaveBeenLastCalledWith(
      "processing/content-dedupe/entries/3/duplicates",
      expect.anything(),
      signal,
      undefined,
    )
    loadDuplicateGroup(3, signal, page, "content-tags")
    expect(mocks.request).toHaveBeenLastCalledWith(
      "processing/content-dedupe/entries/3/duplicates",
      expect.anything(),
      signal,
      { ...page, limit: 20 },
    )
    restoreContentDuplicate(4, page.expectedFingerprint, signal)
    expect(mocks.request).toHaveBeenLastCalledWith(
      "processing/content-dedupe/entries/4/restore",
      {},
      signal,
      { expectedFingerprint: page.expectedFingerprint },
    )
    loadDuplicateGroup(3, signal)
    expect(mocks.request).toHaveBeenLastCalledWith(
      "processing/entries/3/duplicates",
      expect.anything(),
      signal,
      undefined,
    )
  })
  it("数字编号相同也不能复用旧引擎详情缓存", () => {
    expect(duplicateGroupCacheKey(3, "entry", [], "1", "content-tags")).not.toBe(
      duplicateGroupCacheKey(3, "entry", [], "1"),
    )
  })
})

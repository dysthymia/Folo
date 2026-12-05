import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryPublications } from "./content-story-publications-client"
import {
  contentStoryPublicationsSchema,
  useContentStoryPublications,
} from "./content-story-publications-client"
import type { GeneratedFeedQuery } from "./generated-feed-client"

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("./processing-reader-client", async () => ({
  readingRequest: mocks.request,
  readingStorySchema: (await import("zod")).z.unknown(),
}))
const host = document.createElement("div")
const root = createRoot(host)
const query: GeneratedFeedQuery = { mode: "stories", sourceKeys: ["feed/a"] }
let result: ReturnType<typeof useContentStoryPublications>
function Probe({ owner = "owner" }: { owner?: string }) {
  result = useContentStoryPublications(owner, true, query)
  return null
}
afterEach(async () => {
  await act(() => root.render(null))
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("综述发布投影读取", () => {
  it("汇总覆盖不要求旧输入序号，旧综述仍保留严格校验", () => {
    const base = {
      revision: 1,
      title: "汇总",
      itemId: "a",
      sourceKey: "feed/a",
    }
    const parsed = contentStoryPublicationsSchema.parse({
      items: [],
      coverage: [{ ...base, storyId: "ctr_a" }],
    })
    expect(parsed.coverage).toEqual([{ ...base, storyId: "ctr_a" }])
    expect(
      contentStoryPublicationsSchema.safeParse({
        items: [],
        coverage: [{ ...base, storyId: "cts_a" }],
      }).success,
    ).toBe(false)
  })
  it("GET携带当前范围，恢复与读态事件都重新读取持久化覆盖", async () => {
    const publication: ContentStoryPublications = {
      items: [],
      coverage: [
        {
          storyId: "cts_story",
          revision: 1,
          title: "综述",
          itemId: "a",
          sourceKey: "feed/a",
          inputSeq: 1,
        },
      ],
    }
    mocks.request.mockResolvedValueOnce(publication).mockResolvedValue({ items: [], coverage: [] })
    await act(() => root.render(<Probe />))
    expect(mocks.request).toHaveBeenCalledWith(
      `processing/content-stories/publications?query=${encodeURIComponent(JSON.stringify({ ...query, unreadOnly: false, collectedOnly: false }))}&version=`,
      expect.anything(),
      expect.any(AbortSignal),
    )
    expect(result.value?.coverage).toHaveLength(1)
    await act(() => {
      window.dispatchEvent(new Event("processing-reading-invalidated"))
    })
    expect(result.value?.coverage).toHaveLength(0)
    expect(result.correction).toBe(1)
    await act(() => {
      window.dispatchEvent(new Event("processing-story-state-changed"))
    })
    expect(mocks.request).toHaveBeenCalledTimes(3)
    expect(result.correction).toBe(1)
  })
  it("隐藏时暂停轮询，恢复可见只校验版本，未变化时保留展示对象和人工纠错通知", async () => {
    vi.useFakeTimers()
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    mocks.request
      .mockResolvedValueOnce({ items: [], coverage: [], version: "v1" })
      .mockResolvedValue({ version: "v1", unchanged: true })
    await act(() => root.render(<Probe />))
    const first = result.value
    visible.mockReturnValue("hidden")
    await act(() => {
      window.dispatchEvent(new Event("processing-reading-invalidated"))
      vi.advanceTimersByTime(180_000)
    })
    expect(mocks.request).toHaveBeenCalledTimes(1)
    visible.mockReturnValue("visible")
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(mocks.request.mock.calls[1]?.[0]).toMatch(/&version=v1$/u)
    expect(result.value).toBe(first)
    expect(result.correction).toBe(1)
  })
  it("切换账号会取消旧读取，旧账号晚响应不能泄露覆盖", async () => {
    let resolve!: (value: ContentStoryPublications) => void
    mocks.request
      .mockReturnValueOnce(
        new Promise((done) => {
          resolve = done
        }),
      )
      .mockResolvedValueOnce({ items: [], coverage: [] })
    await act(() => root.render(<Probe />))
    const signal = mocks.request.mock.calls[0]![2] as AbortSignal
    await act(() => root.render(<Probe owner="other" />))
    expect(signal.aborted).toBe(true)
    await act(() => {
      resolve({
        items: [],
        coverage: [
          {
            storyId: "cts_old",
            revision: 1,
            title: "旧账号",
            itemId: "old",
            sourceKey: "feed/old",
            inputSeq: 1,
          },
        ],
      })
    })
    expect(result.value?.coverage).toEqual([])
  })
})

import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryPublications } from "./content-story-publications-client"
import { useContentStoryPublications } from "./content-story-publications-client"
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
})

describe("综述发布投影读取", () => {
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
      `processing/content-stories/publications?query=${encodeURIComponent(JSON.stringify({ ...query, unreadOnly: false, collectedOnly: false }))}`,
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

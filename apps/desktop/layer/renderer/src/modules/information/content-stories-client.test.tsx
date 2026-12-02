import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import {
  contentStoryDigestSchema,
  loadContentStory,
  restoreContentStorySource,
  useContentStory,
} from "./content-stories-client"

const mocks = vi.hoisted(() => ({ owner: "owner", visible: true, request: vi.fn() }))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: () => ({ id: mocks.owner }) }))
vi.mock("@follow/store/entry/store", () => ({
  useEntryStore: (selector: (state: { data: { a: { feedId: string } } }) => unknown) =>
    selector({ data: { a: { feedId: "source" } } }),
}))
vi.mock("~/modules/ai-chat/local-provider", () => ({ isLocalFoloHost: () => true }))
vi.mock("./processing-reader-client", () => ({ readingRequest: mocks.request }))
let root: ReturnType<typeof createRoot>
let container: HTMLDivElement
beforeAll(() => {
  ;(globalThis as typeof globalThis & { React: typeof React }).React = React
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  container?.remove()
  vi.clearAllMocks()
  vi.useRealTimers()
  mocks.visible = true
})
const Probe = () => <span>{useContentStory("a", mocks.visible)?.title ?? "none"}</span>
const render = async () => {
  if (!container?.isConnected) {
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => root.render(<Probe />))
}

describe("content stories client", () => {
  it("只读引用批量查询，不可见不请求，账号切换取消旧请求且不泄露旧综述", async () => {
    vi.useFakeTimers()
    let resolve!: (value: { entries: [] }) => void
    mocks.request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    mocks.visible = false
    await render()
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(mocks.request).not.toHaveBeenCalled()
    mocks.visible = true
    await render()
    await act(async () => vi.advanceTimersByTimeAsync(150))
    expect(mocks.request).toHaveBeenCalledWith(
      `processing/content-stories?entries=${encodeURIComponent(JSON.stringify([{ id: "a", sourceKey: "feed/source" }]))}`,
      expect.anything(),
      expect.any(AbortSignal),
    )
    const oldSignal = mocks.request.mock.calls[0]![2] as AbortSignal
    mocks.owner = "other"
    mocks.request.mockResolvedValueOnce({
      entries: [
        {
          id: "a",
          sourceKey: "feed/source",
          story: {
            id: "cts_new",
            title: "新账号综述",
            status: "ready",
            sourceCount: 2,
            revision: 1,
          },
        },
      ],
    })
    await render()
    expect(oldSignal.aborted).toBe(true)
    await act(async () => {
      resolve({ entries: [] })
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(container.textContent).toBe("新账号综述")
  })
  it("精确修订使用只读GET，恢复成功通知列表重新读取", async () => {
    const signal = new AbortController().signal
    loadContentStory("cts_123", signal, 2)
    expect(mocks.request).toHaveBeenCalledWith(
      "processing/content-stories/cts_123?revision=2",
      contentStoryDigestSchema,
      signal,
    )
    mocks.request.mockResolvedValueOnce({ restored: true })
    const invalidate = vi.fn()
    window.addEventListener("processing-reading-invalidated", invalidate)
    await restoreContentStorySource("cts_123", "entry/1", 2, signal)
    expect(mocks.request).toHaveBeenLastCalledWith(
      "processing/content-stories/cts_123/sources/entry%2F1/restore",
      expect.anything(),
      signal,
      { revision: 2 },
    )
    expect(invalidate).toHaveBeenCalledTimes(1)
    window.removeEventListener("processing-reading-invalidated", invalidate)
  })
  it("详情走新端点并验证带引用的独立综述合同", () => {
    const signal = new AbortController().signal
    loadContentStory("cts_123", signal)
    expect(mocks.request).toHaveBeenCalledWith(
      "processing/content-stories/cts_123",
      contentStoryDigestSchema,
      signal,
    )
    expect(contentStoryDigestSchema.safeParse({ id: "story_legacy" }).success).toBe(false)
  })
})

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type {
  ContentStoryRef,
  ContentStorySummary,
  ContentStoryView,
} from "./content-stories-cache"
import { ContentStoriesCache } from "./content-stories-cache"

const entry = (id: string, sourceKey = "feed/source"): ContentStoryRef => ({ id, sourceKey })
const story = (revision = 1): ContentStorySummary => ({
  id: "cts_story",
  title: "综述",
  status: "ready",
  sourceCount: 2,
  revision,
})
const response = (entries: ContentStoryRef[], value = story()): ContentStoryView[] =>
  entries.map((item) => ({ ...item, story: value }))
let cleanups: Array<() => void> = []
beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
})
afterEach(() => {
  cleanups.forEach((stop) => stop())
  cleanups = []
  vi.useRealTimers()
})

describe("ContentStoriesCache", () => {
  it("合并可见引用为不超过100项的串行批次，完成后仍读取新版且快照稳定", async () => {
    const request = vi.fn(async (entries: ContentStoryRef[]) => response(entries))
    const cache = new ContentStoriesCache(request)
    for (let index = 0; index < 101; index++)
      cleanups.push(cache.subscribe(entry(`${index}`), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(request.mock.calls.map(([entries]) => entries.length)).toEqual([100, 1])
    const first = cache.get(entry("0"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(request).toHaveBeenCalledTimes(4)
    expect(cache.get(entry("0"))).toBe(first)
    request.mockImplementation(async (entries) => response(entries, story(2)))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(cache.get(entry("0"))?.revision).toBe(2)
  })
  it("隐藏页面中止请求并停轮询，回到可见时重读；卸载后晚响应不发布", async () => {
    let resolve!: (value: ContentStoryView[]) => void
    const request = vi.fn(
      (_entries: ContentStoryRef[], _signal: AbortSignal) =>
        new Promise<ContentStoryView[]>((done) => {
          resolve = done
        }),
    )
    const cache = new ContentStoriesCache(request)
    const listener = vi.fn()
    const stop = cache.subscribe(entry("a"), listener)
    await vi.advanceTimersByTimeAsync(150)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(request.mock.calls[0]?.[1].aborted).toBe(true)
    resolve(response([entry("a")]))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(listener).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(150)
    expect(request).toHaveBeenCalledTimes(2)
    stop()
    resolve(response([entry("a")]))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(listener).not.toHaveBeenCalled()
    expect(cache.get(entry("a"))).toBeNull()
  })
  it("相同条目编号的不同来源不串用综述，暂时错误保留确认数据", async () => {
    const request = vi.fn(async (entries: ContentStoryRef[]) => response(entries))
    const cache = new ContentStoriesCache(request)
    cleanups.push(cache.subscribe(entry("a"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(entry("a", "feed/other"))).toBeNull()
    request.mockRejectedValueOnce(new Error("offline"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(cache.get(entry("a"))).toEqual(story())
    request.mockResolvedValueOnce([{ ...entry("a"), story: null }])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(cache.get(entry("a"))).toBeNull()
  })
})

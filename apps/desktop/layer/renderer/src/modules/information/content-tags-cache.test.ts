// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ContentTagInput, ContentTagResult } from "./content-tags-cache"
import { ContentTagsCache, ContentTagsRequestError } from "./content-tags-cache"

const entry = (id: string, extra: Partial<ContentTagInput> = {}): ContentTagInput => ({
  id,
  sourceKey: "feed/source",
  title: `文章 ${id}`,
  url: null,
  publishedAt: "2020-01-01T00:00:00.000Z",
  read: false,
  description: null,
  content: null,
  ...extra,
})
const result = (
  input: ContentTagInput,
  status: ContentTagResult["status"] = "ready",
): ContentTagResult => ({
  id: input.id,
  sourceKey: input.sourceKey,
  status,
  labels: [{ id: "ai", name: "人工智能" }],
})
let cleanup: Array<() => void> = []
beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
})
afterEach(() => {
  cleanup.forEach((stop) => stop())
  cleanup = []
  vi.useRealTimers()
})

describe("ContentTagsCache", () => {
  it("ready与excluded只读检查规则开关，排除清空旧标签且重新开启能恢复", async () => {
    let status: ContentTagResult["status"] = "ready"
    const request = vi.fn(
      async (entries: ContentTagInput[], _signal: AbortSignal, _readOnly: boolean) =>
        entries.map((input) => result(input, status)),
    )
    const cache = new ContentTagsCache(request)
    const input = entry("switch")
    cleanup.push(cache.subscribe(input, vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(input)?.status).toBe("ready")
    status = "excluded"
    await vi.advanceTimersByTimeAsync(60_000)
    expect(request.mock.calls.at(-1)?.[2]).toBe(true)
    expect(cache.get(input)).toMatchObject({ status: "excluded", labels: [] })
    status = "ready"
    await vi.advanceTimersByTimeAsync(60_000)
    expect(request.mock.calls.at(-1)?.[2]).toBe(true)
    expect(cache.get(input)).toMatchObject({
      status: "ready",
      labels: [{ id: "ai", name: "人工智能" }],
    })
  })
  it("冷缓存立即接受excluded，同步授权失败也不显示旧标签或失败", async () => {
    const request = vi.fn(
      async (entries: ContentTagInput[], _signal: AbortSignal, readOnly: boolean) => {
        if (readOnly) return entries.map((input) => result(input, "excluded"))
        throw new ContentTagsRequestError("authorization")
      },
    )
    const cache = new ContentTagsCache(request)
    const input = entry("excluded")
    cleanup.push(cache.subscribe(input, vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(input)).toMatchObject({ status: "excluded", labels: [] })
    expect(cache.get(input)?.issue).toBeUndefined()
  })

  it("全中文五十条按JSON的UTF-8字节拆批，每批小于512KiB且不丢后续条目", async () => {
    const seen: string[] = []
    const request = vi.fn(
      async (entries: ContentTagInput[], _signal: AbortSignal, readOnly: boolean) => {
        expect(entries.length).toBeLessThanOrEqual(50)
        // 冷启动只读请求只发送身份，正文预算由后续同步批次承担。
        if (readOnly) return entries.map((input) => result(input))
        expect(
          new TextEncoder().encode(JSON.stringify({ entries })).byteLength,
        ).toBeLessThanOrEqual(512 * 1024)
        seen.push(...entries.map(({ id }) => id))
        return entries.map((input) => result(input))
      },
    )
    const cache = new ContentTagsCache(request)
    for (let index = 0; index < 50; index++)
      cleanup.push(
        cache.subscribe(
          entry(`${index}`, {
            title: "题".repeat(500),
            description: "摘".repeat(1000),
            content: "文".repeat(5000),
          }),
          vi.fn(),
        ),
      )
    await vi.advanceTimersByTimeAsync(150)
    expect(request.mock.calls.length).toBeGreaterThan(1)
    expect(seen).toEqual(Array.from({ length: 50 }, (_, index) => `${index}`))
  })
  it("合并可见项为最多50项的串行批次，ready之后停止轮询；旧未读不截断", async () => {
    let active = 0
    const request = vi.fn(async (entries: ContentTagInput[]) => {
      expect(active++).toBe(0)
      await Promise.resolve()
      active--
      return entries.map((input) => result(input))
    })
    const cache = new ContentTagsCache(request)
    for (let index = 0; index < 101; index++)
      cleanup.push(cache.subscribe(entry(`${index}`), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(request.mock.calls.map(([entries]) => entries.length)).toEqual([50, 50, 1, 50, 50, 1])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(6)
    expect(cache.get(entry("0"))?.status).toBe("ready")
  })

  it("仅pending/running每10秒轮询；failed/missing不自动重试", async () => {
    const request = vi.fn(async (entries: ContentTagInput[]) =>
      entries.map((input) => result(input, request.mock.calls.length <= 2 ? "pending" : "ready")),
    )
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(entry("1"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    await vi.advanceTimersByTimeAsync(9999)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it("read变化同步但保留已确认标签，来源和内容变化不能串用结果", async () => {
    const request = vi.fn(async (entries: ContentTagInput[]) =>
      entries.map((input) => result(input)),
    )
    const cache = new ContentTagsCache(request)
    const input = entry("1")
    const stop = cache.subscribe(input, vi.fn())
    await vi.advanceTimersByTimeAsync(150)
    stop()
    const read = { ...input, read: true }
    expect(cache.get(read)?.status).toBe("ready")
    expect(cache.get({ ...input, sourceKey: "inbox/mail" })).toBeNull()
    expect(cache.get({ ...input, content: "更新正文" })).toBeNull()
    cleanup.push(cache.subscribe(read, vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(request.mock.calls.at(-1)?.[0][0]?.read).toBe(true)
  })

  it("隐藏页面暂停，恢复后合并请求；unknown读态原样传递", async () => {
    const request = vi.fn(async (entries: ContentTagInput[]) =>
      entries.map((input) => result(input)),
    )
    const cache = new ContentTagsCache(request)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    cleanup.push(cache.subscribe(entry("1", { read: null }), vi.fn()))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).not.toHaveBeenCalled()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(150)
    expect(request.mock.calls[0]?.[0][0]?.read).toBeNull()
  })

  it("传输失败不进入永久轮询，账号实例相互隔离", async () => {
    const request = vi.fn(async () => {
      throw new Error("offline")
    })
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(entry("1"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(entry("1"))).toMatchObject({ status: "unavailable", issue: "request" })
    expect(new ContentTagsCache(request).get(entry("1"))).toBeNull()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it("冷启动先显示所有已保存标签，授权同步尚未返回也不等待且仍需同步读态", async () => {
    let finishSync!: (results: ContentTagResult[]) => void
    const request = vi.fn((entries: ContentTagInput[], _signal: AbortSignal, readOnly: boolean) => {
      if (readOnly) return Promise.resolve(entries.map((input) => result(input)))
      return new Promise<ContentTagResult[]>((resolve) => {
        finishSync = resolve
      })
    })
    const cache = new ContentTagsCache(request)
    for (let index = 0; index < 51; index++)
      cleanup.push(cache.subscribe(entry(`${index}`), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    // 第二批旧标签不能被第一批的慢授权阻塞。
    expect(cache.get(entry("50"))?.status).toBe("ready")
    expect(request.mock.calls.map(([, , readOnly]) => readOnly)).toEqual([true, true, false])
    finishSync(Array.from({ length: 50 }, (_, index) => result(entry(`${index}`))))
    await vi.advanceTimersByTimeAsync(0)
    expect(request.mock.calls.at(-1)?.[2]).toBe(false)
    finishSync([result(entry("50"))])
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(4)
  })

  it("服务端没有标签时不虚构排队，提交后才接受真实pending并只读轮询", async () => {
    let finishSync!: (results: ContentTagResult[]) => void
    const request = vi.fn((entries: ContentTagInput[], _signal: AbortSignal, readOnly: boolean) => {
      if (readOnly)
        return Promise.resolve(
          entries.map((input) =>
            result(input, request.mock.calls.length === 1 ? "missing" : "ready"),
          ),
        )
      return new Promise<ContentTagResult[]>((resolve) => {
        finishSync = resolve
      })
    })
    const input = entry("new")
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(input, vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(input)).toBeNull()
    finishSync([result(input, "pending")])
    await vi.advanceTimersByTimeAsync(0)
    expect(cache.get(input)?.status).toBe("pending")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(request.mock.calls.map(([, , readOnly]) => readOnly)).toEqual([true, false, true])
    expect(cache.get(input)?.status).toBe("ready")
  })

  it("同步失败保留服务端已有标签，未知文章仍显示失败且不自动重试", async () => {
    const request = vi.fn(
      async (entries: ContentTagInput[], _signal: AbortSignal, readOnly: boolean) => {
        if (readOnly)
          return entries.map((input) => result(input, input.id === "known" ? "ready" : "missing"))
        throw new Error("authorization unavailable")
      },
    )
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(entry("known"), vi.fn()))
    cleanup.push(cache.subscribe(entry("unknown"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(entry("known"))?.status).toBe("ready")
    expect(cache.get(entry("unknown"))).toMatchObject({ status: "unavailable", issue: "request" })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it("版本不符停止提交和轮询，新可见行也不再消耗官方授权请求", async () => {
    const request = vi.fn(async () => {
      throw new ContentTagsRequestError("version")
    })
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(entry("old-page"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(entry("old-page"))).toMatchObject({ status: "unavailable", issue: "version" })
    cleanup.push(cache.subscribe(entry("next-row"), vi.fn()))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("真实模型失败保留failed，网络错误不冒充该状态", async () => {
    const request = vi.fn(async (entries: ContentTagInput[]) =>
      entries.map((input) => result(input, "failed")),
    )
    const cache = new ContentTagsCache(request)
    cleanup.push(cache.subscribe(entry("model-failed"), vi.fn()))
    await vi.advanceTimersByTimeAsync(150)
    expect(cache.get(entry("model-failed"))).toMatchObject({ status: "failed" })
    expect(cache.get(entry("model-failed"))?.issue).toBeUndefined()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledTimes(2)
  })
})

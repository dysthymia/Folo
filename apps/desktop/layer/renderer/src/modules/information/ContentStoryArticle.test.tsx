import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryDigest } from "./content-stories-client"
import { ContentStoryArticle } from "./ContentStoryArticle"

type UserState = { whoami: { id: string } | null }
const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  restore: vi.fn(),
  owner: null as string | null,
  subscribe: vi.fn(),
}))
vi.mock("@follow/store/user/hooks", () => ({
  useWhoami: () => (mocks.owner ? { id: mocks.owner } : null),
}))
vi.mock("@follow/store/user/store", () => ({ useUserStore: { subscribe: mocks.subscribe } }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("./content-stories-client", () => ({
  loadContentStory: mocks.load,
  restoreContentStorySource: mocks.restore,
}))
const digest: ContentStoryDigest = {
  id: "cts_new",
  title: "综述正文",
  status: "ready",
  revision: 3,
  updatedAt: "2026-11-17T00:00:00Z",
  imagesVerified: false,
  sentences: [
    {
      id: "s1",
      text: '<img src=x onerror="alert(1)">',
      citations: [
        {
          itemId: "a",
          title: "引用文章",
          url: "https://example.com/a",
          quote: "原文证据",
        },
      ],
    },
  ],
  sources: [
    {
      id: "a",
      sourceKey: "feed/source",
      title: "原文标题",
      url: "javascript:alert(1)",
      publishedAt: "2026-11-17T00:00:00Z",
    },
  ],
}
const host = document.createElement("div")
const root = createRoot(host)

const onAccountChange = mocks.subscribe.mock.calls[0]![0] as (
  next: UserState,
  previous: UserState,
) => void
function changeOwner(owner: string | null) {
  const previous = { whoami: mocks.owner ? { id: mocks.owner } : null }
  mocks.owner = owner
  onAccountChange({ whoami: owner ? { id: owner } : null }, previous)
}
beforeEach(() => changeOwner("owner"))
afterEach(async () => {
  await act(() => root.render(null))
  changeOwner(null)
  mocks.load.mockReset()
  mocks.restore.mockReset()
  vi.restoreAllMocks()
})

describe("发布综述阅读正文", () => {
  it("按指定修订展示纯文本与证据，恢复仅提交对应版本原文", async () => {
    mocks.load.mockResolvedValue(digest)
    mocks.restore.mockResolvedValue({ restored: true })
    const ready = vi.fn()
    await act(() =>
      root.render(<ContentStoryArticle storyId="cts_new" revision={3} onReady={ready} />),
    )
    expect(mocks.load).toHaveBeenCalledWith("cts_new", expect.any(AbortSignal), 3)
    expect(ready).toHaveBeenCalledWith(3)
    expect(host.querySelector("h1")?.textContent).toBe("综述正文")
    expect(host.querySelector("img")).toBeNull()
    expect(host.textContent).toContain(digest.sentences[0]!.text)
    expect(host.querySelector("blockquote")?.getAttribute("cite")).toBe("https://example.com/a")
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull()
    const button = host.querySelector("button")!
    await act(() => button.click())
    expect(mocks.restore).toHaveBeenCalledWith("cts_new", "a", 3, expect.any(AbortSignal))
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe("content_stories.restored")
  })
  it("恢复失败保留可重试按钮，不声称原文已经恢复", async () => {
    mocks.load.mockResolvedValue(digest)
    mocks.restore.mockRejectedValue(new Error("offline"))
    await act(() => root.render(<ContentStoryArticle storyId="cts_new" revision={3} />))
    await act(() => host.querySelector("button")!.click())
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("content_stories.restore_failed")
    expect(host.querySelector("button")?.disabled).toBe(false)
  })
  it("不能把服务端返回的另一修订当作请求修订确认已读", async () => {
    mocks.load.mockResolvedValue(digest)
    const ready = vi.fn()
    await act(() =>
      root.render(<ContentStoryArticle storyId="cts_new" revision={2} onReady={ready} />),
    )
    expect(ready).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
  })

  it("重新打开同一修订复用正文，新修订必须重新读取", async () => {
    mocks.load.mockResolvedValueOnce(digest)
    await act(() => root.render(<ContentStoryArticle storyId={digest.id} revision={3} />))
    await act(() => root.render(null))

    const ready = vi.fn()
    await act(() =>
      root.render(<ContentStoryArticle storyId={digest.id} revision={3} onReady={ready} />),
    )
    expect(host.querySelector("h1")?.textContent).toBe(digest.title)
    expect(mocks.load).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledExactlyOnceWith(3)

    mocks.load.mockResolvedValueOnce({ ...digest, revision: 4, title: "新版正文" })
    await act(() =>
      root.render(<ContentStoryArticle storyId={digest.id} revision={4} onReady={ready} />),
    )
    expect(mocks.load).toHaveBeenCalledTimes(2)
    expect(host.querySelector("h1")?.textContent).toBe("新版正文")
    expect(ready).toHaveBeenLastCalledWith(4)
  })

  it("缺少指定修订时重新查询最新正文，不复用旧修订", async () => {
    mocks.load.mockResolvedValueOnce(digest)
    await act(() => root.render(<ContentStoryArticle storyId={digest.id} revision={3} />))
    mocks.load.mockResolvedValueOnce({ ...digest, revision: 4, title: "最新版" })
    await act(() => root.render(<ContentStoryArticle storyId={digest.id} />))
    expect(mocks.load).toHaveBeenLastCalledWith(digest.id, expect.any(AbortSignal), undefined)
    expect(host.querySelector("h1")?.textContent).toBe("最新版")
  })

  it("退出并重新登录同账号后不复用之前的缓存", async () => {
    mocks.load.mockResolvedValue(digest)
    await act(() => root.render(<ContentStoryArticle storyId={digest.id} revision={3} />))
    await act(() => root.render(null))
    changeOwner(null)
    changeOwner("owner")
    await act(() => root.render(<ContentStoryArticle storyId={digest.id} revision={3} />))
    expect(mocks.load).toHaveBeenCalledTimes(2)
  })

  it("退出再登录期间晚到的请求不会回填缓存或确认已读", async () => {
    const first = Promise.withResolvers<ContentStoryDigest>()
    mocks.load.mockReturnValueOnce(first.promise)
    const ready = vi.fn()
    await act(() =>
      root.render(<ContentStoryArticle storyId={digest.id} revision={3} onReady={ready} />),
    )
    changeOwner(null)
    changeOwner("owner")
    await act(() => first.resolve(digest))
    expect(host.querySelector("h1")).toBeNull()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(ready).not.toHaveBeenCalled()

    mocks.load.mockResolvedValueOnce(digest)
    await act(() => host.querySelector("button")!.click())
    expect(mocks.load).toHaveBeenCalledTimes(2)
    expect(ready).toHaveBeenCalledExactlyOnceWith(3)
  })

  it("等待会话期间也能超时重试，晚到旧请求不覆盖正文或确认已读", async () => {
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
    const first = Promise.withResolvers<ContentStoryDigest>()
    mocks.load.mockReturnValueOnce(first.promise)
    const ready = vi.fn()
    await act(() =>
      root.render(<ContentStoryArticle storyId={digest.id} revision={3} onReady={ready} />),
    )
    expect(host.querySelector('[role="status"]')?.textContent).toBe("content_stories.loading")
    await act(() => deadline.abort(new DOMException("timeout", "TimeoutError")))
    expect(ready).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "content_stories.load_failed",
    )
    expect(mocks.load.mock.calls[0]![1].aborted).toBe(true)

    mocks.load.mockResolvedValueOnce({ ...digest, title: "重试后的正文" })
    await act(() => host.querySelector("button")!.click())
    await act(() => first.resolve(digest))
    expect(host.querySelector("h1")?.textContent).toBe("重试后的正文")
    expect(ready).toHaveBeenCalledExactlyOnceWith(3)
  })
})

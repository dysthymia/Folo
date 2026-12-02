import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContentStoryDigest } from "./content-stories-client"
import { ContentStoryArticle } from "./ContentStoryArticle"

const mocks = vi.hoisted(() => ({ load: vi.fn(), restore: vi.fn(), owner: "owner" }))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: () => ({ id: mocks.owner }) }))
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
afterEach(async () => {
  await act(() => root.render(null))
  vi.clearAllMocks()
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
})

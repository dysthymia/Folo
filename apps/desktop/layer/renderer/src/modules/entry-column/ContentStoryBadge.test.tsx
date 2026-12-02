import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import type { ContentStoryDigest } from "~/modules/information/content-stories-client"

import { ContentStoryBadge } from "./ContentStoryBadge"

const mocks = vi.hoisted(() => ({
  owner: "owner",
  story: { id: "cts_story", title: "新标签综述", status: "ready", sourceCount: 2, revision: 1 },
  load: vi.fn(),
}))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: () => ({ id: mocks.owner }) }))
vi.mock("~/modules/information/content-stories-client", () => ({
  useContentStory: () => mocks.story,
  loadContentStory: mocks.load,
}))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
const digest: ContentStoryDigest = {
  id: "cts_story",
  title: "新标签综述",
  status: "ready",
  revision: 1,
  updatedAt: "2026-01-01T00:00:00Z",
  imagesVerified: false,
  sentences: [
    {
      id: "sentence",
      text: "<script>文本而非脚本</script>",
      citations: [
        { itemId: "a", title: "可查证原文", url: "https://example.test/a", quote: "原文中的证据" },
      ],
    },
  ],
  sources: [
    {
      id: "a",
      sourceKey: "feed/source",
      title: "不安全地址只显示文字",
      url: "javascript:alert(1)",
      publishedAt: "2026-01-01T00:00:00Z",
    },
  ],
}
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeAll(() => {
  ;(globalThis as typeof globalThis & { React: typeof React }).React = React
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.clearAllMocks()
  mocks.owner = "owner"
  mocks.story.status = "ready"
})
const render = async (element = <ContentStoryBadge entryId="a" visible />) => {
  if (!container?.isConnected) {
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => root.render(element))
}
const click = async (node: Element) => {
  // 浏览器的真实点击可取消；否则无法检出去掉默认跳转所需的 preventDefault。
  const event = new MouseEvent("click", { bubbles: true, cancelable: true })
  await act(async () => node.dispatchEvent(event))
  return event
}
const open = async () => {
  await render()
  await click(container.querySelector("button")!)
}

describe("ContentStoryBadge", () => {
  it("嵌在文章链接中点击只展开和收起综述，取消链接默认导航且原文引用仍可打开", async () => {
    mocks.load.mockResolvedValue(digest)
    const navigate = vi.fn()
    await render(
      <a href="/timeline/articles/all/a" onClick={navigate}>
        <ContentStoryBadge entryId="a" visible />
      </a>,
    )
    const trigger = container.querySelector("button")!
    const openingClick = await click(trigger)
    expect(openingClick.defaultPrevented).toBe(true)
    expect(navigate).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    const citation = document.querySelector('a[href="https://example.test/a"]')!
    const citationClick = await click(citation)
    expect(citationClick.defaultPrevented).toBe(false)
    expect(citation.getAttribute("target")).toBe("_blank")
    expect(navigate).not.toHaveBeenCalled()
    const closingClick = await click(trigger)
    expect(closingClick.defaultPrevented).toBe(true)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
  })

  it("综述按钮的触摸、双击和中键事件不触发文章行导航", async () => {
    const navigate = vi.fn()
    await render(
      <a
        href="/timeline/articles/all/a"
        onTouchEnd={navigate}
        onDoubleClick={navigate}
        onAuxClick={navigate}
      >
        <ContentStoryBadge entryId="a" visible />
      </a>,
    )
    const trigger = container.querySelector("button")!
    await act(async () => {
      trigger.dispatchEvent(new Event("touchstart", { bubbles: true }))
      trigger.dispatchEvent(new Event("touchend", { bubbles: true }))
    })
    for (const type of ["dblclick", "auxclick"]) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true })
      await act(async () => trigger.dispatchEvent(event))
      expect(event.defaultPrevented).toBe(true)
    }
    expect(navigate).not.toHaveBeenCalled()
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it("只在展开读取综述，纯文本展示带证据原文且关闭后焦点回到入口", async () => {
    mocks.load.mockResolvedValue(digest)
    await render()
    expect(mocks.load).not.toHaveBeenCalled()
    const trigger = container.querySelector("button")!
    await click(trigger)
    expect(mocks.load).toHaveBeenCalledWith("cts_story", expect.any(AbortSignal))
    const panel = document.querySelector('[role="dialog"]')!
    expect(panel.getAttribute("aria-labelledby")).toBeTruthy()
    expect(panel.textContent).toContain("<script>文本而非脚本</script>")
    expect(panel.querySelector("script")).toBeNull()
    expect(panel.querySelector('a[href="https://example.test/a"]')?.textContent).toBe("可查证原文")
    expect(panel.querySelector('a[href^="javascript:"]')).toBeNull()
    await click(
      [...panel.querySelectorAll("button")].find(
        (node) => node.textContent === "content_stories.close",
      )!,
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    // 关闭后的焦点回收经过异步卸载，等待实际结果而非断言事件调度顺序。
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
  })
  it("加载失败可重试，排队和生成阶段不读取详情或提供生成按钮", async () => {
    mocks.load.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(digest)
    await open()
    expect(document.body.textContent).toContain("content_stories.load_failed")
    await click(
      [...document.querySelectorAll("button")].find(
        (node) => node.textContent === "content_stories.retry",
      )!,
    )
    expect(document.body.textContent).toContain("原文中的证据")
    await click(container.querySelector("button")!)
    mocks.story.status = "running"
    await render()
    await click(container.querySelector("button")!)
    expect(document.body.textContent).toContain("content_stories.running")
    expect(mocks.load).toHaveBeenCalledTimes(2)
  })
  it("账号切换关闭旧面板并中止请求，晚返回不能显示上个账号内容", async () => {
    let resolve!: (value: ContentStoryDigest) => void
    mocks.load.mockReturnValueOnce(
      new Promise<ContentStoryDigest>((done) => {
        resolve = done
      }),
    )
    await open()
    const signal = mocks.load.mock.calls[0]![1] as AbortSignal
    mocks.owner = "other"
    await render()
    expect(signal.aborted).toBe(true)
    await act(async () => resolve(digest))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.body.textContent).not.toContain("原文中的证据")
  })
})

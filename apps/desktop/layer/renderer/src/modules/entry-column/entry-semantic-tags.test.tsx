// @vitest-environment jsdom
import type { SemanticEntity } from "@follow/information-core"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"
import { useContentTags } from "~/modules/information/content-tags-client"
import { useProcessingEntryResult } from "~/modules/information/processing-entry-result-client"

import { EntrySemanticTagList, EntrySemanticTags } from "./entry-semantic-tags"

vi.mock("./ContentStoryBadge", () => ({ ContentStoryBadge: () => null }))
vi.mock("~/modules/information/processing-entry-result-client", () => ({
  useProcessingEntryResult: vi.fn(),
}))
vi.mock("~/modules/ai-chat/local-provider", () => ({ isLocalFoloHost: vi.fn(() => false) }))
vi.mock("~/modules/information/content-tags-client", () => ({ useContentTags: vi.fn() }))
vi.mock("react-intersection-observer", () => ({
  useInView: () => ({ ref: vi.fn(), inView: true }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      ({
        "semantic.tags.more_count": `更多标签 +${options?.count}`,
        "semantic.tag.topic:blockchain": "区块链",
        "semantic.tag.topic:ai": "AI",
        "semantic.tag.topic:product": "产品",
        "semantic.tag.event:product_launch": "产品发布",
      })[key] ?? key,
  }),
}))
const entity = (name: string, parentName: string | null = null): SemanticEntity => ({
  kind: parentName ? "product" : "organization",
  name,
  parentName,
  aliases: [],
  confidence: 0.98,
  evidenceIds: ["e1"],
})
const mounts: Array<() => Promise<void>> = []
async function render(element: React.ReactElement) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(element))
  mounts.push(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  return container
}
afterEach(async () => {
  for (const unmount of mounts.splice(0)) await unmount()
  vi.clearAllMocks()
  vi.mocked(isLocalFoloHost).mockReturnValue(false)
})

describe("EntrySemanticTagList", () => {
  it("规则范围排除不显示旧标签、排队或失败，仍保留可见性观察", async () => {
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    vi.mocked(useContentTags).mockReturnValue({
      id: "entry",
      sourceKey: "feed/source",
      status: "excluded",
      labels: [],
    })
    const host = await render(<EntrySemanticTags entryId="entry" />)
    expect(host.textContent).toBe("")
    expect(useContentTags).toHaveBeenCalledWith("entry", true)
  })

  it("本机只展示两个动态标签，不挂载旧评价请求且静态标签不伪装按钮", async () => {
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    vi.mocked(useContentTags).mockReturnValue({
      id: "entry",
      sourceKey: "feed/source",
      status: "ready",
      labels: [
        { id: "ai", name: "人工智能" },
        { id: "claude", name: "Claude" },
      ],
    })
    const host = await render(<EntrySemanticTags entryId="entry" />)
    expect(host.textContent).toBe("人工智能Claude")
    expect(useProcessingEntryResult).not.toHaveBeenCalled()
    expect(host.querySelector("button, [role=button], [aria-label]")).toBeNull()
    expect(useContentTags).toHaveBeenCalledWith("entry", true)
  })

  it("在文章链接内仅展开完整标签，触屏与中键不会打开文章", async () => {
    const names = ["早报主题", "苹果", "OpenAI", "MiniMax", "DeepSeek", "Meta", "字节跳动"]
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    vi.mocked(useContentTags).mockReturnValue({
      id: "entry",
      sourceKey: "feed/source",
      status: "ready",
      labels: names.map((name) => ({ id: name, name })),
    })
    const navigate = vi.fn()
    const host = await render(
      <a
        href="#article"
        onClick={navigate}
        onTouchEnd={navigate}
        onDoubleClick={navigate}
        onAuxClick={navigate}
      >
        <span>标题</span>
        <EntrySemanticTags entryId="entry" />
      </a>,
    )
    const trigger = host.querySelector("button")!
    expect(trigger.textContent).toBe("更多标签 +5")
    expect(host.textContent).not.toContain("DeepSeek")
    const click = new MouseEvent("click", { bubbles: true, cancelable: true })
    await act(async () => trigger.dispatchEvent(click))
    // 只拦冒泡时浏览器仍会跟随外层 href；必须在打开浮层的同一次点击内取消默认动作。
    expect(click.defaultPrevented).toBe(true)
    const panel = document.querySelector('[role="dialog"]')!
    expect([...panel.querySelectorAll("span")].map((node) => node.textContent)).toEqual(names)
    expect(panel.querySelector("a, button")).toBeNull()
    for (const target of [trigger, panel.firstElementChild!]) {
      for (const type of ["touchstart", "touchend", "dblclick", "auxclick"]) {
        await act(async () =>
          target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })),
        )
      }
    }
    await act(async () => panel.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(navigate).not.toHaveBeenCalled()
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
    await act(async () => host.querySelector("span")!.click())
    expect(navigate).toHaveBeenCalledOnce()
  })

  it("本机在收到规则状态前保持安静，真实生成失败单独显示", async () => {
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    vi.mocked(useContentTags).mockReturnValue(null)
    const unknown = await render(<EntrySemanticTags entryId="entry" />)
    expect(unknown.textContent).toBe("")
    expect(useContentTags).toHaveBeenCalledWith("entry", true)
    vi.mocked(useContentTags).mockReturnValue({
      id: "entry",
      sourceKey: "feed/source",
      status: "failed",
      labels: [],
    })
    expect((await render(<EntrySemanticTags entryId="entry" />)).textContent).toBe(
      "content_tags.failed",
    )
  })
  it("本机排队与生成中明确区分，批间对齐继续显示生成中", async () => {
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    for (const status of ["pending", "running"] as const) {
      vi.mocked(useContentTags).mockReturnValue({
        id: "entry",
        sourceKey: "feed/source",
        status,
        labels: [],
      })
      expect((await render(<EntrySemanticTags entryId="entry" />)).textContent).toBe(
        status === "running" ? "content_tags.running" : "content_tags.waiting",
      )
    }
  })
  it("暂缺范围确认的请求失败不在条目行显示状态", async () => {
    vi.mocked(isLocalFoloHost).mockReturnValue(true)
    for (const issue of ["version", "authorization", "request"] as const) {
      vi.mocked(useContentTags).mockReturnValue({
        id: "entry",
        sourceKey: "feed/source",
        status: "unavailable",
        labels: [],
        issue,
      })
      const host = await render(<EntrySemanticTags entryId="entry" />)
      expect(host.textContent).toBe("")
    }
  })
  it("组合领域产品并保留事件与完整实体名称", async () => {
    const host = await render(
      <EntrySemanticTagList
        tags={["topic:blockchain", "topic:product", "event:product_launch"]}
        entities={[entity("MagicBlock Validator", "MagicBlock"), entity("Revolut")]}
        showAll
      />,
    )
    expect(host.textContent).toContain("区块链-产品")
    expect(host.textContent).toContain("产品发布")
    expect(host.textContent).toContain("MagicBlock Validator")
    expect(host.textContent).not.toContain("MagicBlock MagicBlock")
    expect(host.textContent).toContain("Revolut")
    expect(host.textContent).not.toContain("organization:")
    expect(host.querySelector(".truncate")).toBeNull()
    expect(host.querySelector("button")).toBeNull()
  })

  it("旧标签窄栏和宽栏各自显示实际折叠数", async () => {
    const entities = ["苹果", "OpenAI", "MiniMax", "DeepSeek", "Meta", "字节跳动"].map((name) =>
      entity(name),
    )
    const host = await render(
      <EntrySemanticTagList compact tags={["topic:ai"]} entities={entities} />,
    )
    const counts = [...host.querySelectorAll("button span")].map((node) => node.textContent)
    expect(counts).toEqual(["更多标签 +5", "更多标签 +4"])
  })

  it("旧投影兼容且列表不增加逐实体请求，折叠主实体而展开保留全部", async () => {
    const result = {
      itemId: "entry",
      sourceKey: "feed/source",
      sourceId: "feed/source",
      inputSeq: 1,
      decisionId: "decision",
      contentVersion: "v1",
      releaseVersion: 1,
      semanticTags: ["topic:ai", "topic:product"] as const,
      semanticEntities: [entity("Revolut"), entity("Validator", "MagicBlock"), entity("Third")],
    }
    vi.mocked(useProcessingEntryResult).mockReturnValue(result)
    const host = await render(<EntrySemanticTags entryId="entry" />)
    expect(host.textContent).toContain("AI-产品")
    expect(host.textContent).toContain("MagicBlock Validator")
    expect(host.textContent).not.toContain("Third")
    expect(host.querySelector("button")?.textContent).toBe("更多标签 +1")
    expect(useProcessingEntryResult).toHaveBeenCalledWith("entry")
    const all = await render(<EntrySemanticTagList entities={result.semanticEntities} showAll />)
    expect(all.textContent).toContain("Third")
    const empty = await render(<EntrySemanticTagList />)
    expect(empty.textContent).toBe("")
  })
})

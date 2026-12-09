import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ContentRoundup } from "./content-roundups-client"
import { ContentRoundupArticle } from "./ContentRoundupArticle"

const mocks = vi.hoisted(() => ({
  owner: "owner",
  load: vi.fn(),
  prefetch: vi.fn(),
  ready: vi.fn(),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: "en" },
  }),
}))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: () => ({ id: mocks.owner }) }))
vi.mock("@follow/store/entry/hooks", () => ({ usePrefetchEntryDetail: mocks.prefetch }))
vi.mock("~/modules/entry-content/EntryContentForPreview", () => ({
  EntryContentForPreview: ({ entryId }: { entryId: string }) => <div data-preview={entryId} />,
}))
vi.mock("./content-roundups-client", () => ({ loadContentRoundup: mocks.load }))

const inboxId = "100000000000001"
const roundup: ContentRoundup = {
  id: "ctr_a",
  title: "同一事件",
  revision: 4,
  updatedAt: "2026-10-04T13:00:00Z",
  sources: [
    {
      id: "external",
      sourceKey: "feed/source",
      title: "外部文章",
      description: "<strong>简介</strong>",
      sourceTitle: "官方来源",
      labels: [
        { id: "ct_shared", name: "同一事件" },
        { id: "ct_specific", name: "发射窗口" },
        { id: "person_1", name: "林工程师", kind: "person" },
        { id: "organization_1", name: "探索实验室", kind: "organization" },
      ],
      url: "https://example.com/article",
      publishedAt: "2026-10-04T12:34:00Z",
    },
    {
      id: inboxId,
      sourceKey: "inbox/source",
      title: "邮箱文章",
      description: "邮件内容",
      sourceTitle: "订阅邮箱",
      labels: [{ id: "ct_shared", name: "同一事件" }],
      url: null,
      publishedAt: "2026-10-04T12:32:00Z",
    },
    {
      id: "synthetic",
      sourceKey: "document/source",
      title: "无外链文章",
      description: "",
      sourceTitle: "内部资料",
      labels: [],
      url: "javascript:alert(1)",
      publishedAt: "bad-date",
    },
  ],
}

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const render = (storyId = roundup.id, listRevision = 1) =>
  act(() =>
    root.render(
      <ContentRoundupArticle storyId={storyId} listRevision={listRevision} onReady={mocks.ready} />,
    ),
  )
beforeEach(() => {
  vi.resetAllMocks()
  mocks.owner = "owner"
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
})

describe("原生汇总正文", () => {
  it("上次阅读后的进展排在正文前，相关分析可打开，低价值回应默认收起", async () => {
    const source = roundup.sources[0]!
    mocks.load.mockResolvedValue({
      ...roundup,
      sources: [
        { ...source, id: "r", title: "行业回应", readingKind: "reaction" },
        { ...source, id: "a", title: "研究员的独立判断", readingKind: "analysis", related: true },
        {
          ...source,
          id: "u",
          title: "公司更正了数字",
          readingKind: "correction",
          importantUpdate: true,
          highlight: "交付日期改为三月十二日",
        },
      ],
    })
    await render()
    expect(Array.from(host.querySelectorAll("section h2")).map((x) => x.textContent)).toEqual([
      "processing.roundup.new_facts",
      "processing.roundup.related_analysis",
    ])
    expect(host.querySelector("blockquote")?.textContent).toBe("交付日期改为三月十二日")
    const reactions = host.querySelector("details")!
    expect(reactions.open).toBe(false)
    expect(reactions.textContent).toContain("行业回应")
    expect(host.querySelectorAll('a[href="https://example.com/article"]')).toHaveLength(3)
  })

  it("从最新正文按篇呈现原资料、时间与安全的站外链接", async () => {
    mocks.load.mockResolvedValue(roundup)
    await render()
    expect(mocks.load).toHaveBeenCalledWith(roundup.id, expect.any(AbortSignal), mocks.owner)
    expect(host.querySelector("h1")?.textContent).toBe(roundup.title)
    expect(host.querySelectorAll("section")).toHaveLength(0)
    expect(host.querySelectorAll("li")).toHaveLength(3)
    expect(host.textContent).toContain("官方来源")
    // 外部资料简介是文本，不解析其标签；不为危险协议渲染额外链接。
    expect(host.textContent).toContain("<strong>简介</strong>")
    expect(host.querySelector("strong")).toBeNull()
    expect(host.querySelector("time")?.dateTime).toBe(roundup.sources[0]?.publishedAt)
    // 同主题的原文可以有不同的第二个标签，空标签不留占位。
    const [first, second, third] = host.querySelectorAll("li")
    const labels = (row: Element) =>
      Array.from(row.querySelectorAll('time + [role="group"] > span'), (tag) => tag.textContent)
    expect(labels(first!)).toEqual(["同一事件", "发射窗口", "林工程师", "探索实验室"])
    expect(labels(second!)).toEqual(["同一事件"])
    expect(third!.querySelector('[role="group"]')).toBeNull()
    expect(host.querySelectorAll("a")).toHaveLength(1)
    expect(host.querySelector("a")?.href).toBe("https://example.com/article")
    expect(host.querySelector("a")?.rel).toBe("noopener noreferrer")
    expect(mocks.ready).toHaveBeenCalledWith(4)
  })

  it("只有同卡代表的重复来源折叠，可展开并打开原文；观点和外部代表的资料可直接阅读", async () => {
    const [first, second, third] = roundup.sources
    mocks.load.mockResolvedValue({
      ...roundup,
      sources: [
        first,
        { ...second!, duplicateOf: first!.id, read: false },
        { ...third!, title: "独立评论", duplicateOf: "outside" },
      ],
    })
    await render()
    const disclosure = host.querySelector("details")!
    expect(disclosure.open).toBe(false)
    expect(disclosure.querySelector('[aria-label="processing.reader.unread"]')).not.toBeNull()
    expect(disclosure.querySelector("li")?.textContent).toContain("邮箱文章")
    expect(host.querySelector("article > ul > li:last-child")?.textContent).toContain("独立评论")
    await act(() => disclosure.querySelector("summary")!.click())
    expect(disclosure.open).toBe(true)
    expect(disclosure.querySelector("button")?.textContent).toBe(
      "processing.roundup.preview_original",
    )
    expect(mocks.prefetch).not.toHaveBeenCalled()
  })

  it("存在多个报道角度时按首次出现分组，组内保留资料顺序并容纳未分组资料", async () => {
    const [first, second, third] = roundup.sources
    mocks.load.mockResolvedValue({
      ...roundup,
      sources: [
        { ...first!, section: "发射进展" },
        { ...second!, section: null },
        { ...third!, section: "监管回应" },
        { ...first!, id: "update", title: "后续进展", section: "发射进展" },
        { ...third!, id: "older", title: "旧资料" },
      ],
    })
    await render()
    const groups = Array.from(host.querySelectorAll("section"))
    expect(groups.map((group) => group.querySelector("h2")?.textContent)).toEqual([
      "发射进展",
      "processing.roundup.other_materials",
      "监管回应",
    ])
    expect(
      groups.map((group) =>
        Array.from(group.querySelectorAll("li h3"), (heading) => heading.textContent),
      ),
    ).toEqual([["外部文章", "后续进展"], ["邮箱文章", "旧资料"], ["无外链文章"]])
    expect(host.querySelectorAll("li")).toHaveLength(5)
    expect(groups[0]?.querySelector("time + [role=group]")?.textContent).toContain("发射窗口")
  })

  it("一个命名角度混合缺失或空小标题时不分组，也不改变资料顺序", async () => {
    const [first, second, third] = roundup.sources
    mocks.load.mockResolvedValue({
      ...roundup,
      sources: [{ ...first!, section: " " }, { ...second!, section: "发射进展" }, third!],
    })
    await render()
    expect(host.querySelectorAll("section")).toHaveLength(0)
    expect(Array.from(host.querySelectorAll("li h2"), (heading) => heading.textContent)).toEqual(
      roundup.sources.map((source) => source.title),
    )
  })

  it("没有外链则按需展开官方邮箱预览，不改变阅读目标", async () => {
    mocks.load.mockResolvedValue(roundup)
    mocks.prefetch.mockReturnValue({ data: { id: inboxId }, isPending: false })
    await render()
    expect(mocks.prefetch).not.toHaveBeenCalled()
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!
    await act(() => toggle.click())
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(mocks.prefetch).toHaveBeenCalledWith(inboxId, true)
    expect(host.querySelector(`[data-preview="${inboxId}"]`)).not.toBeNull()
    await act(() => toggle.click())
    expect(host.querySelector("[data-preview]")).toBeNull()
  })

  it("加载失败不确认已读，重试成功后才确认实际版本", async () => {
    mocks.load.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(roundup)
    await render()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(mocks.ready).not.toHaveBeenCalled()
    await act(() => host.querySelector("button")!.click())
    expect(mocks.ready).toHaveBeenCalledWith(roundup.revision)
  })

  it("切账号、撤下或换版本后不继续展示或确认旧材料", async () => {
    let oldResponse!: (value: ContentRoundup) => void
    mocks.load
      .mockResolvedValueOnce(roundup)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          oldResponse = resolve
        }),
      )
      .mockRejectedValueOnce(new Error("withdrawn"))
    await render()
    expect(host.textContent).toContain(roundup.title)
    mocks.ready.mockClear()
    await render(roundup.id, 2)
    expect(host.querySelector("article")).toBeNull()
    const signal = mocks.load.mock.calls.at(-1)![1] as AbortSignal
    mocks.owner = "other"
    await render(roundup.id, 2)
    expect(signal.aborted).toBe(true)
    await act(() => oldResponse(roundup))
    expect(host.querySelector("[data-content-roundup]")).toBeNull()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(mocks.ready).not.toHaveBeenCalled()
  })
})

import * as React from "react"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ArticleRecordsPanel } from "./ArticleRecordsPanel"
import { readingRequest } from "./processing-reader-client"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: "en" },
  }),
}))
vi.mock("./processing-reader-client", () => ({ readingRequest: vi.fn() }))

const request = vi.mocked(readingRequest)
const first = {
  id: "gemini",
  sourceKey: "feed/one",
  title: "Gemini first import",
  url: "https://example.com/gemini",
}
const second = { ...first, sourceKey: "feed/two", title: "Gemini second import" }
const response = (entry = first, reason = "First import result") => ({
  entries: [entry],
  selected: entry,
  journalUnavailable: false,
  records: [
    {
      origin: "historical",
      recordId: "existing",
      stage: "tags",
      status: "completed",
      rawResponseState: "missing",
      timestamp: null,
      reason,
    },
  ],
})

let root: Root
let container: HTMLElement
const click = async (element: HTMLElement | null) =>
  act(async () => {
    if (!element) throw new Error("Missing test control")
    element.click()
  })

beforeEach(() => {
  vi.stubGlobal("React", React)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  request.mockReset()
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const render = async () =>
  act(async () => {
    root.render(<ArticleRecordsPanel initial={{ id: first.id, sourceKey: first.sourceKey }} />)
  })

const submitSearch = async (value: string) => {
  const input = container.querySelector("input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true }))
  })
}

describe("ArticleRecordsPanel", () => {
  it("仅按 ID 和来源展示当前条目，明确标记未保存的历史回复", async () => {
    request.mockResolvedValueOnce(response())
    await render()
    expect(request).toHaveBeenCalledWith(
      "processing/article-records?id=gemini&sourceKey=feed%2Fone",
      expect.anything(),
      expect.any(AbortSignal),
    )
    expect(container.textContent).toContain("First import result")
    expect(container.textContent).toContain("processing.article_records.historical")
    const details = container.querySelector("details")!
    await act(async () => {
      details.open = true
      details.dispatchEvent(new Event("toggle"))
    })
    expect(container.textContent).toContain("processing.article_records.response.missing")
  })

  it("本地精确去重和事件恢复无需模型回复，超限时说明是否保留文字", async () => {
    const result = response()
    const base = result.records[0]!
    request.mockResolvedValueOnce({
      ...result,
      records: [
        { ...base, stage: "exact_dedupe" },
        { ...base, recordId: "local-event", stage: "event", execution: "local" },
        { ...base, recordId: "oversize", rawResponseState: "truncated" },
      ],
    })
    await render()
    for (const details of container.querySelectorAll("details"))
      await act(async () => {
        details.open = true
        details.dispatchEvent(new Event("toggle"))
      })
    expect(container.textContent).toContain("processing.article_records.response.local")
    expect(container.textContent).toContain("processing.article_records.response.oversize")
    expect(container.textContent).not.toContain("processing.article_records.response.missing")
  })

  it("同一链接返回多个条目时，先选择来源并在随后切换时隐藏上一条记录", async () => {
    request.mockResolvedValueOnce(response())
    request.mockResolvedValueOnce({
      entries: [first, second],
      selected: null,
      records: [],
      journalUnavailable: false,
    })
    request.mockResolvedValueOnce(response(second, "Second import result"))
    await render()
    await submitSearch(`${first.url}?utm_source=fixture`)
    expect(request).toHaveBeenLastCalledWith(
      "processing/article-records?url=https%3A%2F%2Fexample.com%2Fgemini%3Futm_source%3Dfixture",
      expect.anything(),
      expect.any(AbortSignal),
    )
    expect(container.textContent).not.toContain("First import result")
    const choice = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Gemini second import"),
    )
    await click(choice ?? null)
    expect(request).toHaveBeenLastCalledWith(
      "processing/article-records?id=gemini&sourceKey=feed%2Ftwo",
      expect.anything(),
      expect.any(AbortSignal),
    )
    expect(container.textContent).toContain("Second import result")
    expect(container.textContent).not.toContain("First import result")
  })

  it("侧录暂不可用时仍展示已保存的历史结果", async () => {
    request.mockResolvedValueOnce({ ...response(), journalUnavailable: true })
    await render()
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "processing.article_records.journal_unavailable",
    )
    expect(container.textContent).toContain("First import result")
    expect(container.textContent).toContain("processing.article_records.historical")
  })

  it("不发送带签名或账号凭据的链接并提示按 ID 查找", async () => {
    request.mockResolvedValueOnce(response())
    await render()
    for (const url of [
      "https://example.com/gemini?X-Amz-Signature=fixture",
      "https://example.com/gemini?access%5Ftoken=fixture",
      "https://example.com/gemini?utm_token=fixture",
      "https://user:password@example.com/gemini",
    ]) {
      await submitSearch(url)
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("sensitive_link")
    }
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("拒绝来源不匹配的响应", async () => {
    request.mockResolvedValueOnce(response(second, "Unexpected source"))
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("request_failed")
    expect(container.textContent).not.toContain("Unexpected source")
  })

  it("按需呈现文本回复，禁止渲染 HTML 以及不可展示的响应内容", async () => {
    const historical = response()
    const providerText = '<img src="https://example.com/fixture" onerror="alert(1)">'
    request.mockResolvedValueOnce({
      ...historical,
      records: [
        {
          ...historical.records[0],
          recordId: "visible",
          rawResponseState: "stored",
          rawResponse: providerText,
        },
        {
          ...historical.records[0],
          recordId: "withheld",
          rawResponseState: "withheld",
          rawResponse: "hidden payload",
        },
      ],
    })
    await render()
    expect(container.textContent).not.toContain(providerText)
    await act(async () => {
      for (const details of container.querySelectorAll("details")) {
        details.open = true
        details.dispatchEvent(new Event("toggle"))
      }
    })
    expect(container.querySelector("pre")?.textContent).toBe(providerText)
    expect(container.querySelector("img")).toBeNull()
    expect(container.textContent).toContain("processing.article_records.response.withheld")
    expect(container.textContent).not.toContain("hidden payload")
  })
})

import { expect, it, vi } from "vitest"
import type { ZodType } from "zod"

import { loadContentRoundup } from "./content-roundups-client"
import { readingRequest } from "./processing-reader-client"

vi.mock("./processing-reader-client", () => ({ readingRequest: vi.fn() }))

it("详情响应保留新资料的小标题和标签，并继续接受未提供这两项的旧资料", async () => {
  const source = {
    id: "a",
    sourceKey: "feed/a",
    title: "原文",
    description: "",
    sourceTitle: "来源",
    url: null,
    publishedAt: "2026-10-04T12:34:00Z",
  }
  const labels = [
    { id: "ct_1", name: "发射窗口" },
    { id: "person_1", name: "林工程师", kind: "person" },
    { id: "organization_1", name: "探索实验室", kind: "organization" },
  ]
  // 使用请求实际收到的 schema 解析响应，不连接账号或网络。
  vi.mocked(readingRequest).mockImplementationOnce(async (_, schema: ZodType) =>
    schema.parse({
      id: "ctr_roundup",
      title: "汇总",
      revision: 1,
      updatedAt: "2026-10-04T13:00:00Z",
      sources: [
        { ...source, section: "发射进展", labels },
        { ...source, id: "b", section: null },
        { ...source, id: "c" },
      ],
    }),
  )

  const signal = new AbortController().signal
  const result = await loadContentRoundup("ctr_roundup", signal)
  expect(readingRequest).toHaveBeenCalledWith(
    "processing/content-roundups/ctr_roundup",
    expect.any(Object),
    signal,
  )
  expect(result.sources.map(({ section, labels }) => [section, labels])).toEqual([
    ["发射进展", labels],
    [null, []],
    [undefined, []],
  ])
})

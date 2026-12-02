import { dedupeEntryIdsByTitle, getEntryTitleDedupeKey } from "@follow/store/entry/utils"
import { describe, expect, it } from "vitest"

describe("dedupeEntryIdsByTitle", () => {
  it("内容标签接管时保留同标题但内容不同的文章，上游仍按原规则折叠", () => {
    const articles = [
      { id: "a", title: "每日新闻", content: "国际报道" },
      { id: "b", title: "每日新闻", content: "本地报道" },
    ]
    const options = {
      entryIds: articles.map((entry) => entry.id),
      getTitle: (id: string) => articles.find((entry) => entry.id === id)?.title,
    }
    expect(dedupeEntryIdsByTitle({ ...options, contentTagDedupeManaged: true })).toEqual(["a", "b"])
    expect(dedupeEntryIdsByTitle(options)).toEqual(["a"])
    expect(
      dedupeEntryIdsByTitle({
        ...options,
        entryIds: ["a", "b", "a"],
        contentTagDedupeManaged: true,
      }),
    ).toEqual(["a", "b"])
  })
  it("normalizes title whitespace and case", () => {
    expect(getEntryTitleDedupeKey("  Hello   World  ")).toBe("hello world")
  })

  it("normalizes punctuation as title separators", () => {
    expect(getEntryTitleDedupeKey("Threat\uFF0C hidden wallet")).toBe(
      getEntryTitleDedupeKey("Threat\uFF1A hidden wallet"),
    )
  })

  it("keeps the first entry with the same normalized title", () => {
    const titles: Record<string, string | null | undefined> = {
      "entry-1": "Breaking News",
      "entry-2": "  breaking   news ",
      "entry-3": "Another Item",
    }

    expect(
      dedupeEntryIdsByTitle({
        entryIds: ["entry-1", "entry-2", "entry-3"],
        getTitle: (entryId) => titles[entryId],
      }),
    ).toEqual(["entry-1", "entry-3"])
  })

  it("does not dedupe blank or missing titles", () => {
    const titles: Record<string, string | null | undefined> = {
      "entry-1": "",
      "entry-2": "   ",
      "entry-3": undefined,
    }

    expect(
      dedupeEntryIdsByTitle({
        entryIds: ["entry-1", "entry-2", "entry-3"],
        getTitle: (entryId) => titles[entryId],
      }),
    ).toEqual(["entry-1", "entry-2", "entry-3"])
  })
})

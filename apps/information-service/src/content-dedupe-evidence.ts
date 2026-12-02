import { parseHTML } from "linkedom"

import type { ContentDedupeItem } from "./content-dedupe"
import type { SourceEntry } from "./folo"
import { missingMaterialContext } from "./material-context"
import { incompleteDedupeContext } from "./processing-dedupe"
import type { SemanticDuplicateEntry } from "./semantic-dedupe"
import { MAX_FULL_DEDUPE_CONTENT_LENGTH } from "./semantic-dedupe"

// 明确跳转到本文的“阅读全文”说明当前只是Feed预览，不能用预览的缺失事实判重。
export function contentDedupeNeedsFullText(entry: SourceEntry) {
  if (!entry.url || !entry.content) return false
  const { document } = parseHTML(`<html><body>${entry.content}</body></html>`)
  return [...document.querySelectorAll("a[href]")].some((anchor) => {
    if (
      !/阅读全文|继续阅读|查看全文|read (?:more|full)|continue reading/iu.test(
        anchor.textContent ?? "",
      )
    )
      return false
    try {
      const target = new URL(anchor.getAttribute("href")!, entry.url!)
      const original = new URL(entry.url!)
      return (
        target.hostname.replace(/^www\./u, "") === original.hostname.replace(/^www\./u, "") &&
        target.pathname === original.pathname
      )
    } catch {
      return false
    }
  })
}

// 完整正文保持标点和数字，缺失附件不能被标签片段或正文文字冒充覆盖。
export function contentDedupeEvidence(item: ContentDedupeItem): SemanticDuplicateEntry {
  const material = item.material
  const raw = material?.content?.trim() ?? ""
  const content = raw.length <= MAX_FULL_DEDUPE_CONTENT_LENGTH ? raw : ""
  const missing = material ? missingMaterialContext(material) : ["text"]
  const textComplete = Boolean(
    material && content && !missing.includes("text") && !contentDedupeNeedsFullText(material),
  )
  // 正文提取后可能出现RSS元数据未列出的图片、视频或附件，未核验时只能作为保留方。
  const { document } = parseHTML(`<html><body>${content}</body></html>`)
  const mediaComplete =
    !document.querySelector("video,audio,iframe,object,embed") &&
    (!document.querySelector("img") || material?.context?.images === "complete")
  return {
    itemId: item.entry.id,
    title: item.entry.title,
    sourceTitle: item.entry.sourceKey,
    description: "",
    publishedAt: item.entry.publishedAt,
    urlHost: "",
    content,
    contentComplete: Boolean(
      textComplete && mediaComplete && !missing.length && !incompleteDedupeContext(material!),
    ),
    textContentComplete: textComplete,
    contentVersion: item.version,
  }
}

export function contentDedupeCoverage(
  items: readonly ContentDedupeItem[],
  keepId: string | null,
  hideId: string | null,
) {
  const keep = items.find((item) => item.entry.id === keepId)
  const hide = items.find((item) => item.entry.id === hideId)
  return Boolean(
    keep &&
    hide &&
    keepId !== hideId &&
    contentDedupeEvidence(hide).contentComplete &&
    contentDedupeEvidence(keep).textContentComplete,
  )
}

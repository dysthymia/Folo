import { xStatusId } from "@follow/information-core"
import { parseHTML } from "linkedom"

import type { ContentDedupeItem } from "./content-dedupe"
import type { SourceEntry } from "./folo"
import { missingMaterialContext } from "./material-context"
import { incompleteDedupeContext } from "./processing-dedupe"
import type { SemanticDuplicateEntry } from "./semantic-dedupe"
import { MAX_FULL_DEDUPE_CONTENT_LENGTH } from "./semantic-dedupe"
import { sourceText } from "./service"
import { xDedupePhotos } from "./x-dim-media"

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

// 占位、寒暄或无可识别事实的短句，即使逐字一致，也不能证明来自同一事件。
export function insufficientDedupeText(html: string) {
  const original = sourceText(html).normalize("NFKC").trim()
  const words = original.toLowerCase().replaceAll(/[\p{P}\s]+/gu, "")
  if (
    !words ||
    /^(?:(?:同一篇|本篇)?完整(?:原文|正文)|详见(?:原文|全文)|(?:点击|查看|继续|阅读)(?:原文|全文)|点击查看|感谢分享|谢谢分享|谢谢|支持一下|转发微博|同意|确实如此|说得好|了解了|谢谢关注|goodmorning|thankyou|thanksforsharing|readmore|readfullarticle)+$/u.test(
      words,
    )
  )
    return true
  // 短数据快讯、变更公告仍走已有候选比较；缺少日期、数字、专名编号或具体动作时宁可保留两篇。
  const brief = /\p{Script=Han}/u.test(original)
    ? words.length < 24
    : original.length <= 60 && original.split(/\s+/u).length <= 8
  if (!brief) return false
  return !/\d[\d.,]*\s*(?:[%年月日点票人个元吨股倍万亿]|bps?\b|days?\b|jobs?\b|votes?\b)|\b[A-Z]{2,}[-/]?\d{2,}\b|[^\s，。]{2,}(?:宣布|发布|通过|批准|下调|上调|任命|辞任|撤回|更正|停产|召回|收购|起诉|裁定|开源|上线|暂停|关闭)|\b(?:launched|approved|signed|cut|raised|resigned|recalled|announced|released)\b/iu.test(
    original,
  )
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

// Folo 的原帖引用既可能是 blockquote，也可能是分隔线后的署名正文和末尾的状态链接。
function completeQuote(text: string, compared: string) {
  // 单独排除纯链接，避免同时匹配 URL 尾部标点和空白。
  if (/^(?:https?:\/\/|www\.)\S+$/iu.test(text.replace(/[\s.:：…]+$/u, ""))) return false
  return Boolean(
    /[\p{L}\p{N}]/u.test(text) &&
    !/^(?:引用原帖|查看原帖|原帖不可用|(?:quoted|original|view) (?:tweet|post))[\s.:：…]*$|\.\.\.$|…$|\b(?:show more|tweet unavailable)\b|展开全文|显示更多|(?:图像|图片|视频)(?:未加载|不可用)|(?:image|photo|video) unavailable/iu.test(
      text,
    ) &&
    compared.includes(text),
  )
}

// 归组和去重共用文本/引文可核对性。视觉事实由各自的证据规则判定。
export function contentDedupeReferencesComplete(material: SourceEntry): boolean {
  const postId = xStatusId(material.url)
  if (!postId) return true
  const original = material.originalContent ?? material.content ?? ""
  const { document } = parseHTML(`<html><body>${original}</body></html>`)
  // 每个引用都必须有实际原话。仅链接到另一条状态、截断引文和缺失的第二个引用均不能据以判重。
  const own = document.body.cloneNode(true) as typeof document.body
  for (const node of own.querySelectorAll("blockquote,a,script,style")) node.remove()
  for (const div of own.querySelectorAll("hr + div")) {
    if (/\bLink:\s*$/iu.test(sourceText(div.innerHTML))) div.remove()
  }
  // RSS 的截断尾缀不带“展开全文”链接时，仍不能把片段当作可核对的原帖。
  if (/(?:\.\.\.|…)\s*$/u.test(sourceText(own.innerHTML))) return false
  const compared = sourceText(material.content ?? "")
  const attributed = new Set<Element>()
  for (const div of document.querySelectorAll("hr + div")) {
    if (!/\bLink:\s*/iu.test(sourceText(div.innerHTML))) continue
    const link = div.lastElementChild
    if (
      link?.localName !== "a" ||
      !xStatusId(link.getAttribute("href")) ||
      xStatusId(link.getAttribute("href")) === postId ||
      link.getAttribute("href") !== link.textContent?.trim() ||
      link.previousSibling?.textContent?.trim() !== "Link:" ||
      link.previousSibling?.previousSibling?.nodeName.toLowerCase() !== "br"
    ) {
      return false
    }
    const copy = div.cloneNode(true) as typeof div
    const marker = copy.lastElementChild!
    marker.previousSibling!.remove()
    marker.remove()
    for (const node of copy.querySelectorAll("a,script,style,iframe")) node.remove()
    const attributedText = sourceText(copy.innerHTML)
    const quote = /^[^:：\n]{1,100}[:：]([\s\S]+)$/u.exec(attributedText)?.[1]?.trim()
    if (!quote || !completeQuote(quote, compared)) return false
    attributed.add(link)
  }
  const missingQuote =
    [...document.querySelectorAll("a[href]")].some((anchor) => {
      const target = xStatusId(anchor.getAttribute("href"))
      if (!target || target === postId || anchor.closest("blockquote") || attributed.has(anchor))
        return false
      // 已补读的真实依赖必须精确对应链接、最终帖子身份及实际传给比较器的正文。
      return !material.linkedMaterials?.some(
        (linked) =>
          linked.status === "complete" &&
          linked.url === anchor.getAttribute("href") &&
          xStatusId(linked.resolvedUrl) === target &&
          completeQuote(linked.content ?? "", compared),
      )
    }) ||
    [...document.querySelectorAll("blockquote")].some((quote) => {
      for (const link of quote.querySelectorAll("a,script,style,iframe")) link.remove()
      const text = sourceText(quote.innerHTML)
      return !completeQuote(text, compared)
    })
  return !missingQuote
}

// X 媒体虚化试验只记录规则结论，没有可对比的图像事实；不能拿它或单个 complete 标记当作图像全文。
export function contentDedupeEventEvidence(item: ContentDedupeItem): SemanticDuplicateEntry {
  const entry = contentDedupeEvidence(item)
  const material = item.material
  if (!entry.contentComplete || !material) return entry
  const original = material.originalContent ?? material.content ?? ""
  const { document } = parseHTML(`<html><body>${original}</body></html>`)
  const hasMedia = Boolean(
    document.querySelector("img,video,audio,iframe,object,embed,picture,svg,canvas,source") ||
    material.imageCount ||
    material.mediaLength ||
    material.attachmentsDuration,
  )

  return {
    ...entry,
    title: material.title || entry.title,
    sourceTitle: [material.author, entry.sourceTitle].filter(Boolean).join(" / "),
    contentComplete: !hasMedia && contentDedupeReferencesComplete(material),
  }
}

// 图片只在完整正文、引用、作者和图文布局均可比的既有候选中复核。作者取真实状态地址，不用显示名。
export function comparableDedupePhotos(left: ContentDedupeItem, right: ContentDedupeItem) {
  const a = left.material,
    b = right.material
  if (
    !a ||
    !b ||
    !xStatusId(a.url) ||
    !xStatusId(b.url) ||
    a.title !== b.title ||
    a.publishedAt.slice(0, 10) !== b.publishedAt.slice(0, 10)
  )
    return null
  const author = (url: string) => new URL(url).pathname.split("/")[1]?.toLowerCase()
  const account = author(a.url!)
  if (!account || account === "i" || account !== author(b.url!)) return null
  const photos = [left, right].map((item) => {
    const material = item.material!
    const source = xDedupePhotos(material)
    if (
      !source ||
      sourceText(source.html).length < 24 ||
      !contentDedupeEvidence(item).textContentComplete ||
      !contentDedupeReferencesComplete(material)
    )
      return null
    // 图片是唯一允许稍后用字节相等补足的材料，不把核验结果写回原帖的 context。
    const missing =
      missingMaterialContext(material).some((kind) => kind !== "images") ||
      Object.entries(material.context ?? {}).some(
        ([kind, value]) => kind !== "images" && value !== "complete",
      )
    return missing ? null : source
  })
  const [first, second] = photos
  return first && second && first.html === second.html && first.urls.length === second.urls.length
    ? ([first.urls, second.urls] as const)
    : null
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
    contentDedupeEventEvidence(hide).contentComplete &&
    contentDedupeEventEvidence(keep).contentComplete,
  )
}

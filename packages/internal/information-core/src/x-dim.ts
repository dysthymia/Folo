import { z } from "zod"

export const xDimMatchSchema = z.object({
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().positive(),
  reason: z.string().min(1),
})
export type XDimMatch = z.infer<typeof xDimMatchSchema>

// 表示真实 X 帖子，不接受主页、搜索结果、仅含 X 域名文字的链接或引用链接。
export function xStatusId(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      !/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/u.test(url.hostname)
    )
      return null
    return (
      /^\/(?:\w{1,15}|i\/web)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/u.exec(
        url.pathname,
      )?.[1] ?? null
    )
  } catch {
    return null
  }
}

// 前后台对原帖正文使用同一份摘要输入；只有列表截断摘要时不能重建此证据。
export function xDimBodyProofInput(entry: {
  url?: string | null
  content?: string | null
  description?: string | null
  mediaLength?: number | null
}): string | null {
  const postId = xStatusId(entry.url)
  if (!postId || !entry.content?.trim()) return null
  return JSON.stringify([postId, entry.content, entry.description ?? null, entry.mediaLength ?? 0])
}

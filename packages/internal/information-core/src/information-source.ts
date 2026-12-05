import { z } from "zod"

// 服务端同步来源与客户端读取快照共用字段定义；可选元数据兼容旧订阅和本地搜索来源。
export const informationSourceSchema = z.object({
  key: z.string(),
  kind: z.enum(["feed", "list", "inbox", "x_search"]),
  id: z.string(),
  title: z.string(),
  view: z.number(),
  category: z.string().nullable(),
  hideFromTimeline: z.boolean().optional(),
  siteUrl: z.string().nullish(),
  feedUrl: z.string().nullish(),
  platform: z.string().nullish(),
  // 生成来源只用于阅读，采集侧通过此标记排除它。
  origin: z.enum(["original", "generated"]).optional(),
  xUserId: z.string().nullish(),
  xUsername: z.string().nullish(),
})

export type InformationSource = z.infer<typeof informationSourceSchema>

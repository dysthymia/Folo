import { z } from "zod"

const contentTagSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["person", "organization"]).optional(),
})

// 旧标签没有 kind；新响应最多包含两个窄主题、八个人物和八个机构。
export const contentTagLabelsSchema = z.array(contentTagSchema).max(18)
export type ContentTag = z.infer<typeof contentTagSchema>

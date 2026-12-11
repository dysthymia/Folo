import { z } from "zod"

import { oneTimeToken } from "~/lib/auth"

import { tryLocalInformationRead } from "../information/local-read-access"

const localAISettingsSchema = z.object({
  // 本机对话与后台共用已保存的自定义模型，不能因提供商新增而退回云端。
  provider: z.enum(["qianwen", "codex", "openai-compatible", "openai-api"]),
  model: z.string().min(1),
  hasApiKey: z.boolean(),
})

const oneTimeTokenSchema = z.union([
  z.object({ token: z.string().min(1) }),
  z.object({ data: z.object({ token: z.string().min(1) }) }),
])

export type LocalAISettings = z.infer<typeof localAISettingsSchema>

export const isLocalFoloHost = (hostname = window.location.hostname) => hostname === "local.folo.is"

export const getOneTimeTokenFromResult = (result: unknown) => {
  const parsed = oneTimeTokenSchema.parse(result)
  return "token" in parsed ? parsed.token : parsed.data.token
}

export const getOneTimeToken = async (signal?: AbortSignal) => {
  // 仅使用主站签发的一次性凭据，避免将长期登录信息交给本地服务。
  signal?.throwIfAborted()
  const result = await oneTimeToken.generate(signal ? { fetchOptions: { signal } } : undefined)
  signal?.throwIfAborted()
  return getOneTimeTokenFromResult(result)
}

export const requestLocalAISettings = async (
  generate = getOneTimeToken,
  // 仅依赖 HTTP 调用签名，避免把宿主 fetch 的额外静态属性要求传给测试注入。
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<LocalAISettings> => {
  // 设置读取仅访问本机缓存；模型执行和设置写入仍由各自授权流程处理。
  const localResponse = await tryLocalInformationRead(
    "/information/api/settings",
    "GET",
    new AbortController().signal,
    undefined,
    fetcher,
  )
  const response =
    localResponse ??
    (await (async () => {
      const token = await generate()
      return fetcher("/information/api/settings", {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Folo-One-Time-Token": token },
        cache: "no-store",
      })
    })())

  if (!response.ok) {
    throw new Error(`Failed to load local AI settings: ${response.status}`)
  }

  return localAISettingsSchema.parse(await response.json())
}

export const loadLocalAISettings = () => requestLocalAISettings()

// 日志只接收供应商的最终可展示文本。下列检查也覆盖历史回执与非 JSON 错误页。
export type ArticleRecordTextState = "missing" | "stored" | "redacted" | "truncated" | "withheld"
export type ArticleRecordText = { text?: string; state: ArticleRecordTextState }

const privateKeySuffix =
  /(?:headers?|authorization|authentication|cookies?|cookiejar|apikey|accesskey(?:id)?|privatekey|secretkey|signingkey|token|secret|password|passwd|credentials?|signature)$/i
const privateFields =
  /^(?:auth|useragent|chainofthought|encryptedcontent|(?:thinking|analysis|reasoning)(?:content|text|summary|details)?)$/i
const sensitiveKey = (key: string) => {
  const name = key.replaceAll(/[-_\s]/g, "")
  return privateKeySuffix.test(name) || privateFields.test(name) || /^x-/i.test(key)
}
const authText = /\b(?:bearer|basic)\s+[\w+/.=-]{4,}|-----BEGIN [\w ]*PRIVATE KEY-----/i
const knownCredential =
  /\b(?:sk-[\w-]{8,}|gh[pousr]_\w{10,}|github_pat_\w{10,}|xox[baprs]-[\w-]{8,}|AKIA[A-Z\d]{16}|eyJ[\w-]{6,}\.eyJ[\w-]+\.[\w-]+)/
const hiddenText =
  /<\/?(?:think(?:ing)?|analysis|reasoning)\b|\[\/?(?:analysis|thinking|reasoning)\]|<\|(?:channel\|>analysis|start_header_id\|>assistant[^\n]*analysis)/i
const fieldAssignment = /(?:^|[\s"'?&;,{])([\w-]{1,96})["']?\s*[:=]/g
// 供应商也会通过 type/channel 表示隐藏推理，而不是将文本放在同名字段下。
const privateRole =
  /^(?:reasoning(?:_text|_summary(?:_text)?)?|redacted_thinking|thinking|analysis|chain_of_thought|system|developer)$/i
const taggedRole =
  /["'](?:type|kind|channel|role)["']\s*:\s*["'](?:reasoning(?:_text|_summary(?:_text)?)?|redacted_thinking|thinking|analysis|chain_of_thought|system|developer)["']/i
const urlPattern = /https?:\/\/[^\s"'<>\\]+/gi

function safePlainText(text: string): ArticleRecordText {
  if (
    authText.test(text) ||
    knownCredential.test(text) ||
    hiddenText.test(text) ||
    taggedRole.test(text)
  )
    return { state: "withheld" }
  for (const match of text.matchAll(fieldAssignment))
    if (sensitiveKey(match[1]!)) return { state: "withheld" }
  // 查询串、片段和 URL 自带认证可能含有任意名称的票据，统一移除。
  let changed = false
  const safe = text.replaceAll(urlPattern, (url) => {
    if (!/[?#]/.test(url) && !/^https?:\/\/[^/]*@/i.test(url)) return url
    changed = true
    return url.split(/[?#]/, 1)[0]!.replace(/^(https?:\/\/)[^/]*@/i, "$1")
  })
  return { state: changed ? "redacted" : "stored", text: safe }
}

type PrivacyFlags = { redacted: boolean; truncated: boolean }

function safeTree(
  value: unknown,
  flags: PrivacyFlags,
  budget: { nodes: number; chars: number },
  depth = 0,
): unknown {
  if (--budget.nodes < 0 || depth > 12 || budget.chars <= 0) {
    flags.truncated = true
    return undefined
  }
  if (typeof value === "string") {
    if (value.length > budget.chars || value.length > 8192) {
      flags.truncated = true
      return undefined
    }
    budget.chars -= value.length
    // 嵌套 JSON 字符串也可能携带转义的凭据。遇到需要过滤的封装时整段保留缺失标识。
    const safe = safePlainText(value)
    if (safe.state !== "stored") flags.redacted = true
    if (/\\[u"\\/]/.test(value)) {
      flags.redacted = true
      return undefined
    }
    return safe.text
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return value
  if (typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    const result: unknown[] = []
    for (const item of value) {
      if (budget.nodes <= 0 || budget.chars <= 0) {
        flags.truncated = true
        break
      }
      result.push(safeTree(item, flags, budget, depth + 1))
    }
    return result
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    flags.redacted = true
    return undefined
  }
  for (const marker of ["type", "kind", "channel", "role"]) {
    const field = Object.getOwnPropertyDescriptor(value, marker)
    if (
      field &&
      "value" in field &&
      typeof field.value === "string" &&
      privateRole.test(field.value)
    ) {
      flags.redacted = true
      return undefined
    }
  }
  const result: Record<string, unknown> = Object.create(null)
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (budget.nodes <= 0 || budget.chars <= 0) {
      flags.truncated = true
      break
    }
    budget.nodes--
    budget.chars -= Math.min(key.length, 128)
    if (key.length > 128 || sensitiveKey(key) || safePlainText(key).state !== "stored") {
      flags.redacted = true
      continue
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && "value" in descriptor)
      result[key] = safeTree(descriptor.value, flags, budget, depth + 1)
  }
  return result
}

export function safeArticleRecordValue(value: unknown, flags: PrivacyFlags): unknown {
  return safeTree(value, flags, { nodes: 320, chars: 8192 })
}

export function safeArticleRecordText(value: string, limit = 32768): ArticleRecordText {
  if (!value) return { state: "missing" }
  // 不截取可能跨越敏感字段边界的前缀。超限时只记录状态。
  if (value.length > limit || Buffer.byteLength(value) > limit) return { state: "truncated" }
  const plain = safePlainText(value)
  if (plain.state === "withheld") return plain
  if (/^\s*[[{]/.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value)
      const flags = { truncated: false, redacted: false }
      safeTree(parsed, flags, { nodes: 4096, chars: limit })
      if (flags.truncated) return { state: "truncated" }
      if (flags.redacted) return { state: "withheld" }
    } catch {
      // 损坏或半截 JSON 无法逐字段审计；普通纯文本仍可按原样展示。
      return { state: "withheld" }
    }
  } else if (/\\[u"\\/]/.test(value)) {
    return { state: "withheld" }
  }
  return plain
}

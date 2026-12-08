import { z } from "zod"

import { DECISIONS_CANONICAL_MODEL, DECISIONS_ENDPOINT, DECISIONS_MODEL } from "./decisions-config"

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }
const probability = z.number().finite().min(0).max(1)
const optionalMetrics = {
  confidence: probability.optional(),
  probabilities: z.record(z.string(), probability).optional(),
}
const answerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("noul"), noul: probability, ...optionalMetrics }),
  z.object({ type: z.literal("choice"), choice: z.string(), ...optionalMetrics }),
  z.object({
    type: z.literal("score"),
    score: z.number().finite().nonnegative(),
    legend: z.record(z.string(), z.string()).optional(),
    ...optionalMetrics,
  }),
])
export type DecisionAnswer = z.infer<typeof answerSchema>
export const decisionsUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cost: z.number().finite().nonnegative().nullable().optional(),
})
export type DecisionsUsage = z.infer<typeof decisionsUsageSchema>
const responseSchema = z.object({
  id: z.string().optional(),
  model: z.enum([DECISIONS_MODEL, DECISIONS_CANONICAL_MODEL]),
  provider: z.literal("OpenAI"),
  answers: z.record(z.string(), answerSchema),
  usage: decisionsUsageSchema,
})
export class DecisionsError extends Error {
  constructor(
    public readonly code: "request_limit" | "invalid_response" | "http_error" | "network_error",
    public readonly usage: DecisionsUsage | null = null,
    public readonly status?: number,
  ) {
    super(code)
  }
}

export function parseDecisionsResponse(
  value: unknown,
  questions: Record<string, DecisionQuestion>,
) {
  const usage = z.object({ usage: decisionsUsageSchema }).safeParse(value)
  const invalid = () =>
    new DecisionsError("invalid_response", usage.success ? usage.data.usage : null)
  const rejected = (answer: unknown) =>
    typeof answer === "object" && answer !== null && ("error" in answer || "refusal" in answer)
  const raw = z.object({ answers: z.record(z.string(), z.unknown()) }).safeParse(value)
  const parsed = responseSchema.safeParse(value)
  if (
    !parsed.success ||
    rejected(value) ||
    (raw.success && Object.values(raw.data.answers).some(rejected))
  )
    throw invalid()
  const expected = Object.keys(questions)
  if (
    expected.length !== Object.keys(parsed.data.answers).length ||
    expected.some((id) => !Object.hasOwn(parsed.data.answers, id))
  )
    throw invalid()
  for (const [id, question] of Object.entries(questions)) {
    const answer = parsed.data.answers[id]!
    if (answer.type !== question.type) throw invalid()
    const options =
      question.type === "score"
        ? question.criteria.map((_, index) => String(index))
        : question.type === "choice"
          ? Object.keys(question.criteria)
          : ["true", "false"]
    if (question.type === "choice" && answer.type === "choice" && !options.includes(answer.choice))
      throw invalid()
    if (question.type === "score" && answer.type === "score") {
      if (answer.score > question.criteria.length - 1) throw invalid()
      if (
        answer.legend &&
        (Object.keys(answer.legend).length !== options.length ||
          options.some((key) => answer.legend?.[key] !== question.criteria[Number(key)]))
      )
        throw invalid()
    }
    if (
      answer.probabilities &&
      (Object.keys(answer.probabilities).some((key) => !options.includes(key)) ||
        Math.abs(Object.values(answer.probabilities).reduce((sum, p) => sum + p, 0) - 1) > 0.01)
    )
      throw invalid()
    if (answer.probabilities) {
      if (answer.type === "score") {
        const weighted = Object.entries(answer.probabilities).reduce(
          (sum, [key, p]) => sum + Number(key) * p,
          0,
        )
        if (Math.abs(answer.score - weighted) > 0.02) throw invalid()
      } else if (
        answer.type === "noul" &&
        Math.abs(answer.noul - (answer.probabilities.true ?? 0)) > 0.01
      )
        throw invalid()
    }
  }
  return parsed.data
}

export function serializeDecisionsRequest(input: {
  state: Record<string, unknown>
  questions: Record<string, DecisionQuestion>
}) {
  const body = JSON.stringify({
    model: DECISIONS_MODEL,
    state: input.state,
    questions: input.questions,
  })
  const count = Object.keys(input.questions).length
  if (!count || count > 200 || Buffer.byteLength(body, "utf8") > 128 * 1024)
    throw new DecisionsError("request_limit")
  return body
}

// 只从通过业务校验的回包截取 answers 的原始 JSON。逐个 JSON token 跟踪位置，
// 允许保留空白、转义和数字原貌；隐藏字段、歧义重复键及 HTTP 错误正文均不能进入回执。
function publicAnswersText(wire: string, answers: Record<string, DecisionAnswer>) {
  if (wire.length > 256 * 1024) return undefined
  const tokens = wire.matchAll(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/gu)
  let depth = 0
  let previous = ""
  let start: number | undefined
  let text: string | undefined
  let count = 0
  for (const token of tokens) {
    const value = token[0]
    if (
      depth === 1 &&
      value === ":" &&
      previous.startsWith('"') &&
      JSON.parse(previous) === "answers"
    ) {
      if (start !== undefined || text !== undefined) return undefined
      start = token.index + 1
    } else if (value === "{" || value === "[") depth++
    else if (value === "}" || value === "]") {
      depth--
      if (depth === 1 && start !== undefined) {
        text = wire.slice(start, token.index + 1).trimStart()
        start = undefined
      }
    } else if (start !== undefined && value === ":") count++
    previous = value
  }
  // Zod 仅返回定义过的答案字段。原始对象中多出的任何键（包括被 JSON.parse 覆盖的重名键）
  // 都会增加冒号数，整段原文随即放弃，避免将额外推理、诊断或任意未声明字段持久化。
  const keys = (value: unknown): number =>
    value && typeof value === "object"
      ? Object.values(value).reduce<number>((sum, child) => sum + 1 + keys(child), 0)
      : 0
  return text && count === keys(answers) ? text : undefined
}

export async function requestDecisions(input: {
  apiKey: string
  state: Record<string, unknown>
  questions: Record<string, DecisionQuestion>
  signal: AbortSignal
  fetcher?: (url: string, init: RequestInit) => Promise<Response>
  publicAnswer?: (text: string) => void
}) {
  const body = serializeDecisionsRequest(input)
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
  let response: Response
  try {
    response = await (input.fetcher ?? fetch)(DECISIONS_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
      body,
      signal,
      redirect: "error",
    })
  } catch {
    // Never expose transport errors, which may contain credentials or article text.
    throw new DecisionsError("network_error")
  }
  // 有接收方且 HTTP 成功才读取原始回答文本，响应流始终只消费一次。
  const wire = input.publicAnswer && response.ok ? await response.text().catch(() => "") : undefined
  let value: unknown = null
  if (wire === undefined) value = await response.json().catch(() => null)
  else {
    try {
      value = JSON.parse(wire)
    } catch {
      /* 交给同一个业务协议校验产生错误分类。 */
    }
  }
  if (!response.ok) {
    const usage = z.object({ usage: decisionsUsageSchema }).safeParse(value)
    throw new DecisionsError("http_error", usage.success ? usage.data.usage : null, response.status)
  }
  const result = parseDecisionsResponse(value, input.questions)
  if (wire && input.publicAnswer) {
    try {
      const text = publicAnswersText(wire, result.answers)
      if (text) input.publicAnswer(text)
    } catch {
      /* 旁路原文不可信，协议有效的业务答案仍可使用。 */
    }
  }
  return result
}

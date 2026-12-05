import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { open, stat } from "node:fs/promises"

import { visibleLength } from "@follow/information-core"
import { z } from "zod"

import { contentIdentity } from "./content-identity"
import type { Store } from "./store"

const usageSchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  model: z.string(),
  provider: z.string(),
  purpose: z.enum(["entry", "story", "chat", "preview", "unknown"]).default("unknown"),
  status: z.string(),
  usage: z
    .object({
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      cachedInputTokens: z.number().nonnegative(),
    })
    .nullable(),
})

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (fraction: number) =>
    sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]! : null
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95) }
}

type Purpose = "entry" | "story" | "chat" | "preview" | "unknown"
type Ledger = {
  dev: number
  ino: number
  size: number
  mtime: number
  offset: number
  boundary: string
  calls: number
  failedCalls: number
  unknownUsageCalls: number
  invalidRows: number
  observedFrom: string | null
  tokens: { inputTokens: number; outputTokens: number; cachedInputTokens: number }
  durations: Record<Purpose, number[]>
}
const ledgerCache = new Map<string, Ledger>()

// 仅保存计数和时长；尾部未完成行留在文件中，下一次从其起点重新读取。
async function ledgerBoundary(path: string, offset: number) {
  if (!offset) return ""
  const file = await open(path, "r")
  try {
    const bytes = Buffer.alloc(Math.min(offset, 4096))
    await file.read(bytes, 0, bytes.length, offset - bytes.length)
    return createHash("sha256").update(bytes).digest("hex")
  } finally {
    await file.close()
  }
}

function copyLedger(ledger: Ledger): Ledger {
  return {
    ...ledger,
    tokens: { ...ledger.tokens },
    durations: Object.fromEntries(
      Object.entries(ledger.durations).map(([key, values]) => [key, [...values]]),
    ) as Ledger["durations"],
  }
}

function addLedgerLine(result: Ledger, line: string) {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    result.invalidRows++
    return
  }
  const parsed = usageSchema.safeParse(raw)
  if (!parsed.success) {
    result.invalidRows++
    return
  }
  const row = parsed.data
  result.calls++
  if (row.status !== "succeeded") result.failedCalls++
  if (!result.observedFrom || row.startedAt < result.observedFrom)
    result.observedFrom = row.startedAt
  result.durations[row.purpose].push(
    Math.max(0, Date.parse(row.finishedAt) - Date.parse(row.startedAt)),
  )
  if (!row.usage) result.unknownUsageCalls++
  else
    for (const key of Object.keys(result.tokens) as Array<keyof Ledger["tokens"]>)
      result.tokens[key] += row.usage[key]
}

async function readLedger(path: string): Promise<Ledger | null> {
  try {
    const info = await stat(path)
    const old = ledgerCache.get(path)
    const reuse =
      old &&
      old.dev === info.dev &&
      old.ino === info.ino &&
      info.size >= old.size &&
      (old.size !== info.size || old.mtime === info.mtimeMs) &&
      old.boundary === (await ledgerBoundary(path, old.offset))
    const result: Ledger = reuse
      ? copyLedger(old)
      : {
          dev: info.dev,
          ino: info.ino,
          size: 0,
          mtime: 0,
          offset: 0,
          boundary: "",
          calls: 0,
          failedCalls: 0,
          unknownUsageCalls: 0,
          invalidRows: 0,
          observedFrom: null,
          tokens: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
          durations: { entry: [], story: [], chat: [], preview: [], unknown: [] },
        }
    let tail = ""
    if (result.offset < info.size) {
      const stream = createReadStream(path, {
        encoding: "utf8",
        start: result.offset,
        end: info.size - 1,
      })
      for await (const chunk of stream) {
        tail += chunk
        let newline: number
        while ((newline = tail.indexOf("\n")) !== -1) {
          const line = tail.slice(0, newline).replace(/\r$/u, "")
          result.offset += Buffer.byteLength(tail.slice(0, newline + 1))
          tail = tail.slice(newline + 1)
          addLedgerLine(result, line)
        }
      }
    }
    result.size = info.size
    result.mtime = info.mtimeMs
    result.boundary = await ledgerBoundary(path, result.offset)
    ledgerCache.set(path, result)
    // 末行未换行时只计入本次结果；追加完成后再写入缓存。
    if (tail) {
      const current = copyLedger(result)
      addLedgerLine(current, tail.replace(/\r$/u, ""))
      return current
    }
    return result
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      ledgerCache.delete(path)
      return null
    }
    throw error
  }
}

// 所有比例都附带分母；当前输入快照与模型调用账本分开，失败后的未知用量不当作零。
export async function processingDiagnostics(store: Store, ledgerPath: string, now = new Date()) {
  const completedSeqs = new Set<number>()
  const decisionDurations: number[] = []
  let reused = 0,
    readable = 0,
    hidden = 0,
    needsContext = 0,
    pendingPolicy = 0,
    repairs = 0
  for (const decision of store.processingState.publishedDiagnosticSummaries()) {
    completedSeqs.add(decision.seq)
    decisionDurations.push(decision.durationMs)
    if (decision.reused) reused++
    if (decision.status !== "hide") readable++
    if (decision.status === "hide") hidden++
    if (decision.status === "needs_context") needsContext++
    if (decision.pendingCount > 0) pendingPolicy++
    if (decision.hasRepair) repairs++
  }
  const schedule = store.schedule.snapshot().config
  const sources = new Set(schedule?.sourceKeys ?? [])
  const identities = new Set<string>()
  const lengths: number[] = []
  const days = new Map<
    string,
    { day: string; currentContextsReceived: number; completedContexts: number }
  >()
  const bySource = new Map<string, { sourceKey: string; contexts: number; pending: number }>()
  let total = 0,
    configured = 0,
    pending = 0,
    oldestAge: number | null = null
  for (const input of store.automation.diagnosticInputs()) {
    total++
    identities.add(contentIdentity(input.identity))
    if (input.material === "complete") lengths.push(visibleLength(input.content ?? "", true) ?? 0)
    const complete = completedSeqs.has(input.seq)
    const day = input.receivedAt.slice(0, 10)
    const daily = days.get(day) ?? { day, currentContextsReceived: 0, completedContexts: 0 }
    daily.currentContextsReceived++
    if (complete) daily.completedContexts++
    days.set(day, daily)
    if (
      schedule &&
      sources.has(input.sourceKey) &&
      input.publishedAt &&
      Date.parse(input.publishedAt) >= Date.parse(schedule.historySince) &&
      Date.parse(input.publishedAt) <= now.getTime()
    ) {
      configured++
      const source = bySource.get(input.sourceKey) ?? {
        sourceKey: input.sourceKey,
        contexts: 0,
        pending: 0,
      }
      source.contexts++
      if (!complete) {
        pending++
        source.pending++
        const age = (now.getTime() - Date.parse(input.receivedAt)) / 1000
        oldestAge = Math.max(oldestAge ?? 0, age)
      }
      bySource.set(input.sourceKey, source)
    }
  }
  const ledger = await readLedger(ledgerPath)
  const durationValues = ledger?.durations ?? {
    entry: [],
    story: [],
    chat: [],
    preview: [],
    unknown: [],
  }
  const count = completedSeqs.size
  return {
    observedAt: now.toISOString(),
    scope: {
      currentInputContexts: total,
      configuredInputContexts: configured,
      completedContexts: count,
      uniqueCurrentItems: identities.size,
    },
    material: {
      complete: lengths.length,
      denominator: total,
      visibleCharacters: distribution(lengths),
    },
    backlog: { contexts: pending, oldestAgeSeconds: oldestAge, bySource: [...bySource.values()] },
    decisions: { count, reused, durationMs: distribution(decisionDurations) },
    readingOutcomes: {
      denominator: count,
      readableDecisions: readable,
      hiddenDecisions: hidden,
      materialNeedsContext: needsContext,
      policyPending: pendingPolicy,
      auditedRepairs: repairs,
      auditedFalseHideRate: null,
      storyFactPrecision: null,
      dedupeRecallRate: null,
    },
    modelCalls: {
      ledgerAvailable: ledger !== null,
      observedFrom: ledger?.observedFrom ?? null,
      calls: ledger?.calls ?? 0,
      failedCalls: ledger?.failedCalls ?? 0,
      unknownUsageCalls: ledger?.unknownUsageCalls ?? 0,
      invalidRows: ledger?.invalidRows ?? 0,
      knownUsage: ledger?.tokens ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      completeUsage: ledger !== null && ledger.unknownUsageCalls === 0 && ledger.invalidRows === 0,
      durationMs: Object.fromEntries(
        Object.entries(durationValues).map(([purpose, values]) => [purpose, distribution(values)]),
      ),
    },
    dailyCurrentContexts: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    capacityPerDay: null,
    backlogRecoverySeconds: null,
    semanticAcceptance: "awaiting_user_confirmed_samples" as const,
  }
}

export function diagnosticsApi(store: Store, ledgerPath: string) {
  return {
    async handle(method: string, path: string): Promise<object | undefined> {
      return method === "GET" && path === "/diagnostics"
        ? { diagnostics: await processingDiagnostics(store, ledgerPath) }
        : undefined
    },
  }
}

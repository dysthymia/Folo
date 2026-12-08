import { createHash } from "node:crypto"
import { Worker } from "node:worker_threads"

import { hasSensitiveArticleUrl } from "@follow/information-core"

import type { ArticleRecordTextState } from "./article-records-journal-privacy"
import { safeArticleRecordText, safeArticleRecordValue } from "./article-records-journal-privacy"
import { articleRecordSchema, articleRecordWorkerSource } from "./article-records-journal-worker"
import { originalUrlIdentity, xPostId } from "./content-identity"

export { safeArticleRecordText, safeArticleRecordValue } from "./article-records-journal-privacy"

export type ArticleRecordRef = {
  id: string
  sourceKey: string
  url?: string | null
  title?: string | null
  materialFingerprint?: string | null
  inputSummary?: string | null
  parsed?: unknown
  action?: string
  reason?: string
}
export type ArticleRecordStage =
  | "tags"
  | "calibration"
  | "exact_dedupe"
  | "semantic_dedupe"
  | "event"
  | "roundup"
  | "filter"
  | "story"
export type ArticleRecordWrite = {
  stage: ArticleRecordStage
  execution?: "local"
  status: "pending" | "completed" | "failed" | "skipped"
  refs: ArticleRecordRef[]
  batchId?: string
  callId?: string
  rule?: string
  version?: string
  model?: string
  startedAt?: number
  durationMs?: number
  inputSummary?: string
  rawResponse?: string
  parsed?: unknown
  action?: string
  reason?: string
  usage?: unknown
}
export type ArticleRecordEntry = Omit<ArticleRecordWrite, "refs"> & {
  recordId: number
  recordedAt: number
  ref: ArticleRecordRef
  rawResponseState: ArticleRecordTextState
  truncated: boolean
  redacted: boolean
}

type Lookup = { id?: string; url?: string; sourceKey?: string }
type ReadResult = ArticleRecordRef[] | ArticleRecordEntry[]
type Reply = { op: string; seq: number; seqs?: number[]; ok: boolean; result: ReadResult }
type PendingRead = { resolve: (result: ReadResult) => void; reject: (reason: Error) => void }
const unavailable = () => new Error("文章处理记录暂时不可用")
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const safeId = (id?: string) =>
  Boolean(id && id.length <= 512 && safeArticleRecordText(id, 1024).state === "stored")

export function articleRecordUrlKey(value?: string | null): string | null {
  if (!value || value.length > 4096) return null
  const identity = originalUrlIdentity(value)
  if (!identity) return null
  // 校验原始查询参数，避免规范化移除追踪参数时一起移除凭据线索。
  if (hasSensitiveArticleUrl(new URL(value))) return null
  const post = xPostId({ url: identity })
  return post ? `x:${post}` : `url:${identity}`
}

function prepareWrite(owner: string, record: ArticleRecordWrite) {
  if (!owner || owner.length > 1024 || !record.refs.length) return null
  const flags = { redacted: false, truncated: record.refs.length > 64 }
  function text(value: string | null | undefined, limit: number) {
    if (!value) return undefined
    const result = safeArticleRecordText(value, limit)
    if (result.state === "redacted" || result.state === "withheld") flags.redacted = true
    if (result.state === "truncated") flags.truncated = true
    return result.text
  }
  let size = 0
  const refs = []
  for (const ref of record.refs.slice(0, 64)) {
    // 源与条目标识必须完整匹配；遇到可疑身份直接跳过，避免脱敏后串到其他原文。
    if (!safeId(ref.sourceKey) || !safeId(ref.id)) {
      flags.redacted = true
      continue
    }
    const urlKey = articleRecordUrlKey(ref.url)
    if (ref.url && !urlKey) flags.redacted = true
    const payload = JSON.stringify({
      id: ref.id,
      sourceKey: ref.sourceKey,
      title: text(ref.title, 1024),
      // 非 HTTP(S)、用户密码与签名链接整体舍弃，避免保留无效或可执行的回溯地址。
      url: urlKey ? text(ref.url, 2048) : undefined,
      materialFingerprint: text(ref.materialFingerprint, 256),
      inputSummary: text(ref.inputSummary, 2048),
      action: text(ref.action, 512),
      reason: text(ref.reason, 1024),
      parsed: safeArticleRecordValue(ref.parsed, flags),
    } satisfies ArticleRecordRef)
    size += Buffer.byteLength(payload) + 256
    refs.push({ id: ref.id, sourceKey: ref.sourceKey, payload, urlHash: urlKey && hash(urlKey) })
  }
  if (!refs.length) return null
  const raw = safeArticleRecordText(record.rawResponse ?? "")
  if (raw.state === "truncated") flags.truncated = true
  if (raw.state === "withheld" || raw.state === "redacted") flags.redacted = true
  const body = JSON.stringify({
    stage: record.stage,
    execution: record.execution === "local" ? "local" : undefined,
    status: record.status,
    batchId: text(record.batchId, 256),
    callId: text(record.callId, 256),
    rule: text(record.rule, 512),
    version: text(record.version, 256),
    model: text(record.model, 256),
    startedAt: Number.isFinite(record.startedAt) ? record.startedAt : undefined,
    durationMs: Number.isFinite(record.durationMs) ? record.durationMs : undefined,
    inputSummary: text(record.inputSummary, 2048),
    rawResponseState: raw.state,
    rawResponse: raw.text,
    parsed: safeArticleRecordValue(record.parsed, flags),
    usage: safeArticleRecordValue(record.usage, flags),
    action: text(record.action, 512),
    reason: text(record.reason, 1024),
    ...flags,
  })
  return { refs, body, size: size + Buffer.byteLength(body), owner: hash(owner) }
}

export class ArticleRecordsJournal {
  private worker?: Worker
  private closed = false
  private stopping?: Promise<void>
  private finishClose?: () => void
  private batch: (NonNullable<ReturnType<typeof prepareWrite>> & { seq: number })[] = []
  private scheduled?: NodeJS.Immediate
  private writes = new Map<number, number>()
  private reads = new Map<number, PendingRead>()
  private queuedBytes = 0
  private sequence = 0
  private dropped = 0
  private failed = 0
  private stored = 0
  constructor(private readonly path: string) {}

  diagnostics() {
    return {
      queued: this.writes.size,
      queuedBytes: this.queuedBytes,
      stored: this.stored,
      failed: this.failed,
      dropped: this.dropped,
    }
  }

  private start() {
    if (this.worker) return this.worker
    const worker = new Worker(articleRecordWorkerSource, {
      eval: true,
      execArgv: [],
      workerData: { path: this.path, schema: articleRecordSchema },
    })
    this.worker = worker
    worker.on("message", (reply: Reply) => {
      if (reply.op === "record") {
        for (const seq of reply.seqs ?? []) this.acknowledge(seq, reply.ok)
        return
      }
      if (reply.op === "close") return
      const read = this.reads.get(reply.seq)
      this.reads.delete(reply.seq)
      if (reply.ok) read?.resolve(reply.result)
      else read?.reject(unavailable())
      if (!this.reads.size && !this.closed) worker.unref()
    })
    worker.on("error", () => {
      // 线程的 exit 统一释放等待者。捕获 error 避免日志异常终止主服务。
    })
    worker.on("exit", () => {
      this.failed += this.writes.size
      if (this.scheduled) clearImmediate(this.scheduled)
      this.scheduled = undefined
      this.batch = []
      this.writes.clear()
      this.queuedBytes = 0
      for (const read of this.reads.values()) read.reject(unavailable())
      this.reads.clear()
      this.worker = undefined
      this.finishClose?.()
    })
    worker.unref()
    return worker
  }

  private acknowledge(seq: number, ok: boolean) {
    this.queuedBytes -= this.writes.get(seq) ?? 0
    this.writes.delete(seq)
    if (ok) this.stored++
    else this.failed++
  }

  private flush() {
    if (this.scheduled) clearImmediate(this.scheduled)
    this.scheduled = undefined
    const batch = this.batch
    this.batch = []
    // 同一轮标签和事件处理常产生 80 余条记录；一组共享 sidecar 事务和 fsync。
    for (let start = 0; start < batch.length; start += 32) {
      const records = batch.slice(start, start + 32)
      try {
        this.start().postMessage({ op: "record", records })
      } catch {
        for (const record of records) this.acknowledge(record.seq, false)
      }
    }
  }

  record(owner: string, record: ArticleRecordWrite): void {
    try {
      if (this.closed || this.writes.size >= 256 || this.queuedBytes >= 2 * 1024 * 1024) {
        this.dropped++
        return
      }
      const prepared = prepareWrite(owner, record)
      if (!prepared || this.queuedBytes + prepared.size > 2 * 1024 * 1024) {
        this.dropped++
        return
      }
      const seq = ++this.sequence
      this.batch.push({ seq, ...prepared })
      this.scheduled ??= setImmediate(() => this.flush())
      this.writes.set(seq, prepared.size)
      this.queuedBytes += prepared.size
    } catch {
      this.failed++
    }
  }

  private request(op: "read" | "find", params: Record<string, unknown>): Promise<ReadResult> {
    if (this.closed || this.reads.size >= 16) return Promise.reject(unavailable())
    return new Promise((resolve, reject) => {
      const seq = ++this.sequence
      try {
        this.flush()
        const worker = this.start()
        worker.postMessage({ op, seq, ...params })
        this.reads.set(seq, { resolve, reject })
        worker.ref()
      } catch {
        reject(unavailable())
      }
    })
  }

  async read(owner: string, sourceKey: string, id: string): Promise<ArticleRecordEntry[]> {
    if (!owner || owner.length > 1024 || !safeId(sourceKey) || !safeId(id)) return []
    return (await this.request("read", {
      owner: hash(owner),
      sourceKey,
      id,
    })) as ArticleRecordEntry[]
  }

  async find(owner: string, { id, url, sourceKey }: Lookup): Promise<ArticleRecordRef[]> {
    if (!owner || owner.length > 1024 || (!id && !url)) return []
    if ((id && !safeId(id)) || (sourceKey && !safeId(sourceKey))) return []
    const key = articleRecordUrlKey(url)
    if (url && !key) return []
    return (await this.request("find", {
      owner: hash(owner),
      id,
      sourceKey,
      urlHash: key && hash(key),
    })) as ArticleRecordRef[]
  }

  close(): Promise<void> {
    if (this.stopping) return this.stopping
    this.closed = true
    this.flush()
    const { worker } = this
    if (!worker) return Promise.resolve()
    // FIFO 关闭屏障让所有已接收写入先完成，等待关闭只发生在进程退出/测试清理。
    this.stopping = new Promise((resolve) => {
      this.finishClose = resolve
      worker.ref()
      worker.postMessage({ op: "close" })
    })
    return this.stopping
  }
}

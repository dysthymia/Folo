import type { ContentTag } from "./content-tag-schema"

export type ContentTagInput = {
  id: string
  sourceKey: string
  title: string
  url: string | null
  publishedAt: string
  read: boolean | null
  description: string | null
  content: string | null
  materialVersion?: string | null
}
export type ContentTagResult = {
  id: string
  sourceKey: string
  status: "pending" | "running" | "ready" | "failed" | "missing" | "excluded" | "unavailable"
  labels: ContentTag[]
  issue?: "version" | "authorization" | "request"
}
export class ContentTagsRequestError extends Error {
  constructor(readonly kind: "version" | "authorization" | "request") {
    super(kind)
  }
}
type RequestTags = (
  entries: ContentTagInput[],
  signal: AbortSignal,
  readOnly: boolean,
) => Promise<ContentTagResult[]>
type CachedTags = { input: ContentTagInput; result: ContentTagResult; synced: boolean }
const identity = (entry: Pick<ContentTagInput, "id" | "sourceKey">) =>
  JSON.stringify([entry.sourceKey, entry.id])
// 可见性会在异步请求之间变化，每次重新读取而非沿用开始时的状态。
const pageHidden = () => document.visibilityState === "hidden"
// 直接比较正文引用和值，避免列表每次渲染反复序列化和解析完整正文。
const sameContent = (a: ContentTagInput, b: ContentTagInput) =>
  a.id === b.id &&
  a.sourceKey === b.sourceKey &&
  a.title === b.title &&
  a.url === b.url &&
  a.publishedAt === b.publishedAt &&
  a.description === b.description &&
  a.content === b.content &&
  a.materialVersion === b.materialVersion
const sameInput = (a: ContentTagInput | undefined, b: ContentTagInput) =>
  !!a && a.read === b.read && sameContent(a, b)

// 每个账号一个批量调度器；只请求可见条目，完成与排除状态低频检查规则变化。
export class ContentTagsCache {
  private cache = new Map<string, CachedTags>()
  private watched = new Map<string, { input: ContentTagInput; listeners: Set<() => void> }>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private controller: AbortController | null = null
  private rerun = false
  private versionMismatch = false

  constructor(private request: RequestTags) {}

  get(input: ContentTagInput): ContentTagResult | null {
    const cached = this.cache.get(identity(input))
    return cached && sameContent(cached.input, input) ? cached.result : null
  }

  subscribe(input: ContentTagInput, listener: () => void) {
    const key = identity(input)
    let watched = this.watched.get(key)
    if (!watched) {
      watched = { input, listeners: new Set() }
      this.watched.set(key, watched)
    }
    watched.input = input
    watched.listeners.add(listener)
    if (this.watched.size === 1) document.addEventListener("visibilitychange", this.onVisibility)
    this.schedule(150)
    return () => {
      watched.listeners.delete(listener)
      if (!watched.listeners.size) this.watched.delete(key)
      if (!this.watched.size) {
        document.removeEventListener("visibilitychange", this.onVisibility)
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
        this.controller?.abort()
      }
    }
  }

  private onVisibility = () => {
    if (document.visibilityState === "hidden") {
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
      this.controller?.abort()
    } else this.schedule(150)
  }

  private schedule(delay: number) {
    if (document.visibilityState === "hidden" || !this.watched.size) return
    if (this.controller) {
      this.rerun = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.refresh()
    }, delay)
  }

  private async refresh() {
    if (this.controller || pageHidden() || this.versionMismatch) return
    const inputs = [...this.watched.values()]
      .map(({ input }) => input)
      .filter((input) => {
        const cached = this.cache.get(identity(input))
        // 页面已过期只能刷新恢复，不再为这些行反复提交同样会被拒绝的请求。
        if (cached?.result.issue === "version") return false
        return (
          !cached ||
          !cached.synced ||
          !sameInput(cached.input, input) ||
          cached.result.status === "pending" ||
          cached.result.status === "running" ||
          cached.result.status === "ready" ||
          cached.result.status === "excluded"
        )
      })
    if (!inputs.length) return
    const controller = new AbortController()
    this.controller = controller
    this.rerun = false
    try {
      // 刷新后的冷缓存先走本机只读通道；所有可见旧标签先显示，再等待官方授权同步。
      const cold = inputs.filter((input) => !this.cache.has(identity(input)))
      for (let offset = 0; offset < cold.length; offset += 50) {
        if (controller.signal.aborted || pageHidden()) break
        const batch = cold.slice(offset, offset + 50)
        try {
          const results = await this.request(batch, controller.signal, true)
          if (controller.signal.aborted) break
          for (const input of batch) {
            const result = results.find((item) => identity(item) === identity(input))
            // 只预先显示已保存的标签；missing 不能伪装为生成任务，也不能代替读态同步。
            if (result?.status === "ready" || result?.status === "excluded")
              this.publish(input, result, false)
          }
        } catch (error) {
          // 只读失败仍可继续原有幂等同步，不触发额外模型重试。
          if (controller.signal.aborted) break
          if (error instanceof ContentTagsRequestError && error.kind === "version") {
            this.versionMismatch = true
            for (const input of inputs) this.publishUnavailable(input, "version")
            return
          }
        }
      }
      // 只在请求阶段编码一次材料，按 UTF-8 字节预算拆批，避免全中文正文超过服务端限制。
      const encoder = new TextEncoder()
      const sizes = inputs.map((input) => encoder.encode(JSON.stringify(input)).byteLength)
      const envelopeBytes = encoder.encode('{"entries":[]}').byteLength
      // 单请求在途，同时限制五十项和 512KiB；剩余条目留给后续批次，不截断队列。
      for (let offset = 0; offset < inputs.length;) {
        if (controller.signal.aborted || pageHidden()) break
        const batch: ContentTagInput[] = []
        let bytes = envelopeBytes
        while (offset < inputs.length && batch.length < 50) {
          const input = inputs[offset]!
          if (!this.watched.has(identity(input))) {
            offset++
            continue
          }
          const nextBytes = sizes[offset]! + (batch.length ? 1 : 0)
          if (batch.length && bytes + nextBytes > 512 * 1024) break
          batch.push(input)
          bytes += nextBytes
          offset++
        }
        if (!batch.length) continue
        let results: ContentTagResult[]
        let synced = true
        try {
          // 元数据已经同步的等待项只读状态；首次和读态变化才提交幂等同步。
          const readOnly = batch.every(
            (input) =>
              this.cache.get(identity(input))?.synced &&
              sameInput(this.cache.get(identity(input))?.input, input),
          )
          results = await this.request(batch, controller.signal, readOnly)
        } catch (error) {
          if (controller.signal.aborted) break
          if (error instanceof ContentTagsRequestError && error.kind === "version") {
            this.versionMismatch = true
            for (const input of inputs) this.publishUnavailable(input, "version")
            return
          }
          // 首次网络失败停止轮询；已有标签或范围排除结果继续低频检查。
          synced = false
          const issue = error instanceof ContentTagsRequestError ? error.kind : "request"
          results = batch.map((input) => {
            const saved = this.get(input)
            // 同步授权暂不可用时保留刚读取的已有标签，不能把成功记录改显示为生成失败。
            return saved?.status === "ready" || saved?.status === "excluded"
              ? saved
              : { ...input, status: "unavailable", labels: [], issue }
          })
        }
        if (controller.signal.aborted) break
        for (const input of batch) {
          const key = identity(input)
          const result = results.find((item) => identity(item) === key) ?? {
            id: input.id,
            sourceKey: input.sourceKey,
            status: "missing",
            labels: [],
          }
          this.publish(input, result, synced)
        }
      }
    } finally {
      this.controller = null
      if (this.rerun) this.schedule(150)
      else if (
        [...this.watched.values()].some(({ input }) => {
          const status = this.get(input)?.status
          return status === "pending" || status === "running"
        })
      )
        this.schedule(10_000)
      else if (
        [...this.watched.values()].some(({ input }) => {
          const status = this.get(input)?.status
          return status === "ready" || status === "excluded"
        })
      )
        // 只读刷新可发现规则开关变化，排除状态不能变成永久缓存。
        this.schedule(60_000)
    }
  }

  private publishUnavailable(input: ContentTagInput, issue: ContentTagResult["issue"]) {
    const saved = this.get(input)
    this.publish(
      input,
      saved?.status === "ready" || saved?.status === "excluded"
        ? saved
        : { id: input.id, sourceKey: input.sourceKey, status: "unavailable", labels: [], issue },
      false,
    )
  }

  private publish(input: ContentTagInput, result: ContentTagResult, synced: boolean) {
    const key = identity(input)
    this.cache.delete(key)
    // 服务端范围排除优先于旧标签显示，失败回退也只能复用当前这份结果。
    const next = result.status === "excluded" ? { ...result, labels: [] } : result
    this.cache.set(key, { input, result: next, synced })
    this.watched.get(key)?.listeners.forEach((listener) => listener())
    for (const cachedKey of this.cache.keys()) {
      if (this.cache.size <= 2000) break
      if (!this.watched.has(cachedKey)) this.cache.delete(cachedKey)
    }
  }
}

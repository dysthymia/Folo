export type ContentStoryRef = { id: string; sourceKey: string }
export type ContentStorySummary = {
  id: string
  title: string
  status: "pending" | "running" | "ready" | "failed"
  sourceCount: number
  revision: number | null
}
export type ContentStoryView = ContentStoryRef & { story: ContentStorySummary | null }
type RequestStories = (
  entries: ContentStoryRef[],
  signal: AbortSignal,
) => Promise<ContentStoryView[]>
const identity = (entry: ContentStoryRef) => JSON.stringify([entry.sourceKey, entry.id])
const hidden = () => document.visibilityState === "hidden"

/** 每个账号独立缓存，只批量查询可见条目；读取不会触发模型或改动原文角色。 */
export class ContentStoriesCache {
  private cache = new Map<string, ContentStorySummary | null>()
  private watched = new Map<string, { entry: ContentStoryRef; listeners: Set<() => void> }>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private controller: AbortController | null = null
  private rerun = false

  constructor(private request: RequestStories) {}

  get(entry: ContentStoryRef) {
    return this.cache.get(identity(entry)) ?? null
  }

  subscribe(entry: ContentStoryRef, listener: () => void) {
    const key = identity(entry)
    let watch = this.watched.get(key)
    if (!watch) {
      watch = { entry, listeners: new Set() }
      this.watched.set(key, watch)
    }
    watch.listeners.add(listener)
    if (this.watched.size === 1) document.addEventListener("visibilitychange", this.onVisibility)
    this.schedule(150)
    return () => {
      watch.listeners.delete(listener)
      if (!watch.listeners.size) this.watched.delete(key)
      if (!this.watched.size) {
        document.removeEventListener("visibilitychange", this.onVisibility)
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
        this.controller?.abort()
      }
    }
  }

  private onVisibility = () => {
    if (hidden()) {
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
      this.controller?.abort()
    } else this.schedule(150)
  }

  private schedule(delay: number) {
    if (hidden() || !this.watched.size) return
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
    if (this.controller || hidden() || !this.watched.size) return
    const entries = [...this.watched.values()].map(({ entry }) => entry)
    const controller = new AbortController()
    this.controller = controller
    this.rerun = false
    try {
      // 轻量编号分批串行读取，既不上传材料，也不因单个坏批次阻塞其余可见条目。
      for (let offset = 0; offset < entries.length; offset += 100) {
        if (controller.signal.aborted || hidden()) break
        const batch = entries
          .slice(offset, offset + 100)
          .filter((entry) => this.watched.has(identity(entry)))
        if (!batch.length) continue
        try {
          const results = await this.request(batch, controller.signal)
          if (controller.signal.aborted) break
          for (const entry of batch) {
            const key = identity(entry)
            const next = results.find((result) => identity(result) === key)?.story ?? null
            const previous = this.cache.get(key)
            // 快照引用稳定，避免每次轮询令全部文章重新渲染。
            if (JSON.stringify(previous) === JSON.stringify(next)) continue
            this.cache.delete(key)
            this.cache.set(key, next)
            this.watched.get(key)?.listeners.forEach((listener) => listener())
          }
        } catch {
          // 暂时失败保留已确认综述，下一轮只读重试，不发起生成请求。
          if (controller.signal.aborted) break
        }
      }
      for (const key of this.cache.keys()) {
        if (this.cache.size <= 2000) break
        if (!this.watched.has(key)) this.cache.delete(key)
      }
    } finally {
      this.controller = null
      // 已完成综述也可能新增材料，因此可见期间每十五秒读取一次轻量版本。
      this.schedule(this.rerun ? 150 : 15_000)
    }
  }
}

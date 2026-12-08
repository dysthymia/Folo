import type { FoloReader, Source, SourceEntry } from "./folo"
import { resolveRuleSourceKeys } from "./processing-rule-scope"
import { sqliteBusyCode } from "./sqlite-write"
import type { Store } from "./store"

const PAGE_SIZE = 40
const FEEDS_PER_REQUEST = 100
const REFRESH_INTERVAL = 5 * 60_000
const INTERVAL = 90_000
const COMPLETE_INTERVAL = 15 * 60_000
const MAX_OLDEST_PAGES_PER_RUN = 8
const MAX_WINDOWS_PER_RUN = 4
const RECENT_REQUESTS_PER_RUN = 4
const RECENT_QUEUE_RESERVE = 8
const RECENT_WINDOW = 24 * 60 * 60_000

type Stream = {
  sources: Source[]
  cursor?: string
  exhausted: boolean
  entries: SourceEntry[]
}
type UnreadReader = Pick<FoloReader, "session" | "unreadPage">
type ViewScan = { streams: Stream[]; restartAt: number }
type PrefetchTiming = {
  startedAt: number
  elapsedMs: number
  sessionMs?: number
  recentRead?: {
    requested: number
    received: number
    elapsedMs: number
    streams: number
    groups: Array<{
      index: number
      rows: number | null
      oldestArrival?: number
      newestArrival?: number
    }>
  }
  reservedQueued: number
  oldestQueued: number
  spareQueued: number
  recentRemaining: number
}
const time = (entry: SourceEntry) => Date.parse(entry.publishedAt)
const arrival = (entry: SourceEntry) => Date.parse(entry.insertedAt ?? entry.publishedAt)
const identity = (entry: SourceEntry) => `${entry.sourceKey}\u0000${entry.id}`
const compare = (a: SourceEntry, b: SourceEntry) =>
  time(a) - time(b) || identity(a).localeCompare(identity(b))

function sourceStreams(sources: Source[]): Stream[] {
  const views = new Map<number, Source[]>()
  const groups = sources.flatMap((source) => {
    if (source.origin === "generated" || source.kind === "x_search") return []
    if (source.kind !== "feed") return [[source]]
    const feeds = views.get(source.view) ?? []
    feeds.push(source)
    views.set(source.view, feeds)
    return []
  })
  for (const feeds of views.values()) {
    for (let i = 0; i < feeds.length; i += FEEDS_PER_REQUEST) {
      groups.push(feeds.slice(i, i + FEEDS_PER_REQUEST))
    }
  }
  return groups.map((group) => ({ sources: group, exhausted: false, entries: [] }))
}

async function nextPage(
  stream: Stream,
  reader: UnreadReader,
  signal: AbortSignal,
  withContent: boolean,
) {
  if (stream.sources[0]?.kind === "inbox") {
    // 邮箱接口没有正序。只有完整读取有界未读目录后才能参与全局时间排序。
    let cursor: string | undefined
    const entries = new Map<string, SourceEntry>()
    for (let i = 0; i < 16; i++) {
      signal.throwIfAborted()
      const page = await reader.unreadPage(stream.sources, { cursor, limit: 100, signal })
      for (const entry of page) entries.set(identity(entry), entry)
      if (page.length < 100)
        return { entries: [...entries.values()].sort(compare), exhausted: true }
      const boundary = time(page.at(-1)!) + 1
      if (cursor && boundary >= Date.parse(cursor)) throw new Error("unread_inbox_boundary")
      cursor = new Date(boundary).toISOString()
    }
    throw new Error("unread_inbox_limit")
  }
  for (const limit of [PAGE_SIZE, 100]) {
    const page = await reader.unreadPage(stream.sources, {
      cursor: stream.cursor,
      limit,
      signal,
      ...(withContent && { withContent }),
    })
    if (page.some((row, index) => index > 0 && time(page[index - 1]!) > time(row))) {
      throw new Error("unread_page_order")
    }
    if (page.length < limit) return { entries: page.sort(compare), exhausted: true }
    const boundary = time(page.at(-1)!)
    const cursor = new Date(boundary - 1).toISOString()
    // 留下一毫秒重叠页尾。时间相同的记录占满一页时，再用官方上限扩页一次。
    const entries = page.filter((entry) => time(entry) < boundary).sort(compare)
    if (entries.length && (!stream.cursor || cursor > stream.cursor))
      return { entries, cursor, exhausted: false }
  }
  throw new Error("unread_page_boundary")
}

/** 逐页合并不同来源的最早未读，只有覆盖到的部分交给规则队列。 */
export class ContentUnreadPrefetch {
  private version = ""
  private roundupSources = new Set<string>()
  private views: ViewScan[] = []
  private streams: Stream[] = []
  private viewOffset = 0
  private recentStreams: Stream[] = []
  private sourceViews = new Map<string, number>()
  private recentOffset = 0
  private recentAt = 0
  private recentRequestsLeft = 0
  private recentEntries: SourceEntry[] = []
  private nextAt = 0
  private failures = 0

  constructor(
    private readonly store: Store,
    private readonly reader: () => Promise<UnreadReader>,
    private readonly reportTiming?: (timing: PrefetchTiming) => void,
  ) {}

  async run(signal: AbortSignal, now = Date.now()) {
    if (signal.aborted || !this.store.ownerId || !this.store.schedule.activation().enabled)
      return null
    const owner = this.store.ownerId
    const version = this.store.contentAutomation.queueVersion()
    if (version !== this.version) {
      this.reset(version, now)
      this.nextAt = 0
      this.failures = 0
    }
    if (!this.streams.length || now < this.nextAt) return null
    this.nextAt = now + INTERVAL
    if (!this.store.contentTags.prefetchCapacity()) return null
    let queued = 0
    let checked = 0
    let deferred = false
    const startedAt = Date.now()
    let sessionMs: number | undefined
    let recentRead: PrefetchTiming["recentRead"]
    let reservedQueued = 0
    let spareQueued = 0
    try {
      const reader = await this.reader()
      if ((await reader.session()).ownerId !== owner) throw new Error("unread_account_mismatch")
      sessionMs = Date.now() - startedAt
      const authorized = () =>
        !signal.aborted &&
        this.store.ownerId === owner &&
        this.store.contentAutomation.queueVersion() === version

      if (now >= this.recentAt) {
        this.recentAt = now + REFRESH_INTERVAL
        this.recentRequestsLeft = Math.min(this.recentStreams.length, RECENT_REQUESTS_PER_RUN)
      }
      if (this.recentRequestsLeft) {
        // 大于一轮容量时分散同一轮的请求额度，避免不同来源总在同一个时间点争抢入队名额。
        const requested =
          this.recentStreams.length > RECENT_REQUESTS_PER_RUN ? 1 : this.recentRequestsLeft
        this.recentRequestsLeft -= requested
        const recentStartedAt = Date.now()
        const recent = await this.readRecent(reader, signal, now, requested)
        if (!authorized()) return null
        deferred = recent.deferred
        this.recentEntries = recent.entries
        recentRead = {
          requested,
          received: recent.received,
          elapsedMs: Date.now() - recentStartedAt,
          streams: this.recentStreams.length,
          groups: recent.coverage,
        }
      }
      if (!authorized()) return null
      const reserved = await this.store.waitForWrite(() =>
        authorized() ? this.drainRecent(now, RECENT_QUEUE_RESERVE) : { checked: 0, queued: 0 },
      )
      checked = reserved.checked
      queued = reserved.queued
      reservedQueued = queued

      const unavailable = new Set<ViewScan>()
      let readsLeft = MAX_OLDEST_PAGES_PER_RUN
      // 各阅读视图独立记游标，文章和社交媒体都可以提前处理各自首页的最旧未读。
      for (let window = 0; window < MAX_WINDOWS_PER_RUN && queued < PAGE_SIZE; window++) {
        if (!authorized() || !this.store.contentTags.prefetchCapacity()) break
        const view = this.nextView(now, unavailable)
        if (!view) break
        const missing = view.streams.filter((stream) => !stream.exhausted && !stream.entries.length)
        for (let i = 0; i < missing.length && readsLeft > 0; i += 4) {
          const slice = missing.slice(i, i + Math.min(readsLeft, 4))
          readsLeft -= slice.length
          const pages = await Promise.allSettled(
            slice.map((stream) =>
              nextPage(
                stream,
                reader,
                signal,
                stream.sources.some((source) => this.roundupSources.has(source.key)),
              ),
            ),
          )
          pages.forEach((page, index) => {
            if (page.status === "fulfilled") Object.assign(slice[index]!, page.value)
            else deferred = true
          })
        }
        if (!authorized()) break
        if (view.streams.some((stream) => !stream.exhausted && !stream.entries.length)) {
          unavailable.add(view)
          continue
        }
        const upper = Math.min(
          Infinity,
          ...view.streams
            .filter((stream) => !stream.exhausted)
            .map((stream) => time(stream.entries.at(-1)!)),
        )
        const earliest = view.streams
          .flatMap((stream) => stream.entries.filter((entry) => time(entry) <= upper))
          .sort(compare)
          .slice(0, Math.min(PAGE_SIZE - queued, Math.ceil(PAGE_SIZE / this.views.length)))
        if (!earliest.length) {
          view.restartAt = now + COMPLETE_INTERVAL
          continue
        }
        const batch = await this.store.waitForWrite(() =>
          authorized()
            ? this.store.contentTags.prefetchUnread(earliest, now)
            : { checked: 0, queued: 0 },
        )
        if (!batch.checked) break
        checked += batch.checked
        queued += batch.queued
        const dispatched = new Set(earliest.slice(0, batch.checked).map(identity))
        for (const stream of view.streams)
          stream.entries = stream.entries.filter((entry) => !dispatched.has(identity(entry)))
        // 扫描预算耗尽只暂停本轮。只有读完当前视图才回到首页核对新的未读位置。
        if (view.streams.every((stream) => stream.exhausted && !stream.entries.length))
          view.restartAt = now + REFRESH_INTERVAL
      }
      if (authorized()) {
        // 最旧未读按原顺序用完本轮机会后，才可用剩余名额，并给下一轮保留完整一批库存。
        const spare = Math.min(
          PAGE_SIZE - queued,
          this.store.contentTags.prefetchCapacity() - PAGE_SIZE,
        )
        const overflow = await this.store.waitForWrite(() =>
          authorized() ? this.drainRecent(now, spare) : { checked: 0, queued: 0 },
        )
        checked += overflow.checked
        queued += overflow.queued
        spareQueued = overflow.queued
      }
      this.failures = 0
      return checked || deferred ? { checked, queued, ...(deferred && { deferred }) } : null
    } catch (error) {
      if (signal.aborted) return null
      if (sqliteBusyCode(error)) throw error
      this.failures++
      this.nextAt =
        Date.now() + Math.min(COMPLETE_INTERVAL, INTERVAL * 2 ** Math.min(this.failures - 1, 4))
      return { checked, queued, deferred: true }
    } finally {
      this.reportTiming?.({
        startedAt,
        elapsedMs: Date.now() - startedAt,
        sessionMs,
        recentRead,
        reservedQueued,
        oldestQueued: queued - reservedQueued - spareQueued,
        spareQueued,
        recentRemaining: this.recentEntries.length,
      })
    }
  }

  private drainRecent(now: number, limit: number) {
    let checked = 0
    let queued = 0
    while (this.recentEntries.length && queued < limit) {
      const batch = this.store.contentTags.prefetchUnread(this.recentEntries, now, limit - queued)
      if (!batch.checked) break
      this.recentEntries = this.recentEntries.slice(batch.checked)
      checked += batch.checked
      queued += batch.queued
    }
    return { checked, queued }
  }

  private nextView(now: number, unavailable: Set<ViewScan>) {
    for (let i = 0; i < this.views.length; i++) {
      const view = this.views[this.viewOffset]!
      this.viewOffset = (this.viewOffset + 1) % this.views.length
      if (unavailable.has(view) || view.restartAt > now) continue
      if (view.restartAt) {
        view.streams = view.streams.map(({ sources }) => ({
          sources,
          exhausted: false,
          entries: [],
        }))
        view.restartAt = 0
      }
      return view
    }
  }

  private async readRecent(reader: UnreadReader, signal: AbortSignal, now: number, count: number) {
    const indices: number[] = []
    const groups = Array.from({ length: count }, () => {
      const stream = this.recentStreams[this.recentOffset]!
      indices.push(this.recentOffset)
      this.recentOffset = (this.recentOffset + 1) % this.recentStreams.length
      return stream.sources
    })
    const pages = await Promise.allSettled(
      groups.map((sources) =>
        reader.unreadPage(sources, {
          limit: PAGE_SIZE,
          signal,
          sortOrder: "desc",
          ...(sources.some((source) => this.roundupSources.has(source.key)) && {
            withContent: true,
          }),
        }),
      ),
    )
    const replaced = new Set(groups.flatMap((group) => group.map(({ key }) => key)))
    const byView = new Map<number, Map<string, SourceEntry>>()
    // 本轮已请求的来源以官方未读页为准，其他来源已取得的候选可以继续使用。
    for (const entry of [
      ...this.recentEntries.filter(({ sourceKey }) => !replaced.has(sourceKey)),
      ...pages.flatMap((page) => (page.status === "fulfilled" ? page.value : [])),
    ]) {
      const arrived = arrival(entry)
      const view = this.sourceViews.get(entry.sourceKey)
      if (view === undefined || arrived < now - RECENT_WINDOW || arrived > now) continue
      const entries = byView.get(view) ?? new Map<string, SourceEntry>()
      entries.set(identity(entry), entry)
      byView.set(view, entries)
    }
    // 每个视图按入库时间排序，交替取样使高频视图不能独占全部新文章名额。
    const lanes = [...byView.values()].map((entries) =>
      [...entries.values()].sort((a, b) => arrival(b) - arrival(a) || compare(a, b)),
    )
    const entries: SourceEntry[] = []
    const length = Math.max(0, ...lanes.map((lane) => lane.length))
    for (let i = 0; i < length; i++) {
      for (const lane of lanes) {
        const entry = lane[i]
        if (entry) entries.push(entry)
      }
    }
    return {
      entries,
      received: pages.filter((page) => page.status === "fulfilled").length,
      // 只记录分组序号、页数与入库时间边界，不记录来源名、文章或模型材料。
      coverage: pages.map((page, i) => {
        if (page.status === "rejected") return { index: indices[i]!, rows: null }
        const arrivals = page.value.map(arrival).filter(Number.isFinite)
        return {
          index: indices[i]!,
          rows: page.value.length,
          ...(arrivals.length
            ? { oldestArrival: Math.min(...arrivals), newestArrival: Math.max(...arrivals) }
            : {}),
        }
      }),
      deferred: pages.some((page) => page.status === "rejected"),
    }
  }

  private reset(version: string, now: number) {
    this.version = version
    this.views = []
    this.viewOffset = 0
    this.recentStreams = []
    this.sourceViews.clear()
    this.roundupSources.clear()
    this.recentOffset = 0
    this.recentAt = now + INTERVAL
    this.recentRequestsLeft = 0
    this.recentEntries = []
    const config = this.store.automation.effective().config
    if (!config) {
      this.streams = []
      return
    }
    const rules = config.rules.flatMap((rule) => {
      const actions = rule.actions.filter(
        (action) => "engine" in action && action.engine === "content",
      )
      if (!rule.enabled || !actions.length) return []
      // 去重、综述与汇总的候选范围同样需要预取标签。
      return [
        { ...rule, actions },
        ...actions.flatMap((action) =>
          "scope" in action ? [{ ...rule, when: action.scope, actions: [action] }] : [],
        ),
      ]
    })
    // 只在汇总涉及的来源页请求随页正文，沿用现有页数和容量，不逐帖补抓。
    this.roundupSources = new Set(
      resolveRuleSourceKeys(
        this.store,
        rules.filter((rule) => rule.actions.some((action) => action.type === "group_entries")),
      ),
    )
    const allowed = new Set(resolveRuleSourceKeys(this.store, rules))
    this.streams = sourceStreams(this.store.sources().filter((source) => allowed.has(source.key)))
    const byView = new Map<number, Stream[]>()
    for (const stream of this.streams) {
      const view = stream.sources[0]!.view
      const group = byView.get(view) ?? []
      group.push(stream)
      byView.set(view, group)
      for (const source of stream.sources) this.sourceViews.set(source.key, view)
    }
    this.views = [...byView.values()].map((streams) => ({ streams, restartAt: 0 }))
    // 交错视图后遍历每一组，来源少的视图不会让来源多的一侧长期漏查一半的组。
    const longest = Math.max(0, ...this.views.map(({ streams }) => streams.length))
    for (let i = 0; i < longest; i++)
      for (const { streams } of this.views) {
        const stream = streams[i]
        if (stream) this.recentStreams.push(stream)
      }
  }
}

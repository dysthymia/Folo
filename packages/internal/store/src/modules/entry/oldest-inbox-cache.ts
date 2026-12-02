import type { InboxListEntry, InboxListEntryResponse } from "@follow-app/client-sdk"

interface InboxSnapshot {
  result?: InboxListEntryResponse
  pending?: Promise<InboxListEntryResponse>
  readChanges: Array<{ matches: (item: InboxListEntry) => boolean; read: boolean }>
}

export const createInboxLoadBudget = () => ({
  pages: 64,
  bytes: 8 * 1024 * 1024,
  deadline: Date.now() + 60_000,
})
type InboxLoadBudget = ReturnType<typeof createInboxLoadBudget>
type InboxLoader = (
  cursor: string | undefined,
  limit: number,
  timeout: number,
) => Promise<InboxListEntryResponse>

/** 页尾同时间的条目一起返回，时间游标才能覆盖完整边界。 */
export function takeEntryPageWithTies<T extends { entries: { publishedAt: string } }>(
  items: T[],
  limit: number,
): T[] {
  if (items.length <= limit || limit < 1) return items.slice(0, Math.max(0, limit))
  const boundary = Date.parse(items[limit - 1]!.entries.publishedAt)
  let end = limit
  while (end < items.length && Date.parse(items[end]!.entries.publishedAt) === boundary) end++
  return items.slice(0, end)
}

/** 邮件接口只提供倒序；完整拉取有界的未读目录后才能确定真正的最早一篇。 */
export class OldestInboxCache {
  private scope?: object
  private owner?: string
  private generation = 0
  private snapshots = new Map<string, InboxSnapshot>()

  markRead(matches: (item: InboxListEntry) => boolean, read: boolean) {
    // 未展示的目录也参与批量已读；请求中的目录在完成后重放相同修改。
    for (const snapshot of this.snapshots.values()) {
      if (snapshot.pending) snapshot.readChanges.push({ matches, read })
      for (const item of snapshot.result?.data ?? []) if (matches(item)) item.read = read
    }
  }

  clear() {
    this.generation++
    this.snapshots.clear()
  }

  async get({
    client,
    owner,
    inboxId,
    refresh,
    load,
    budget = createInboxLoadBudget(),
  }: {
    client: object
    owner?: string
    inboxId: string
    refresh: boolean
    load: InboxLoader
    budget?: InboxLoadBudget
  }): Promise<InboxListEntryResponse> {
    // 账户或 API 实例切换后不复用上一个账户的目录，也不接收其迟到结果。
    if (this.scope !== client || this.owner !== owner) {
      this.scope = client
      this.owner = owner
      this.clear()
    }
    let snapshot = this.snapshots.get(inboxId)
    if (snapshot?.pending) return snapshot.pending
    if (!refresh && snapshot?.result) return snapshot.result
    snapshot = { readChanges: [] }
    this.snapshots.set(inboxId, snapshot)
    const current = snapshot
    const generation = this.generation
    current.pending = this.loadAll(load, budget).then((result) => {
      if (this.generation !== generation) throw new Error("阅读状态已变化，请重新加载未读邮件")
      for (const change of current.readChanges) {
        for (const item of result.data) if (change.matches(item)) item.read = change.read
      }
      current.readChanges = []
      current.result = result
      return result
    })
    try {
      return await current.pending
    } finally {
      current.pending = undefined
    }
  }

  private async loadAll(
    load: InboxLoader,
    budget: InboxLoadBudget,
  ): Promise<InboxListEntryResponse> {
    const entries = new Map<string, InboxListEntry>()
    let cursor: string | undefined
    // 全站扫描共享页数、大小和耗时预算；无法完整覆盖时明确报错。
    while (budget.pages > 0 && Date.now() < budget.deadline) {
      budget.pages--
      const response = await load(cursor, 40, Math.min(15_000, budget.deadline - Date.now()))
      budget.bytes -= new TextEncoder().encode(JSON.stringify(response.data)).length
      if (budget.bytes < 0 || Date.now() > budget.deadline) break
      for (const item of response.data) entries.set(item.entries.id, item)
      if (response.data.length < 40) {
        return {
          ...response,
          data: [...entries.values()].sort(
            (left, right) =>
              Date.parse(left.entries.publishedAt) - Date.parse(right.entries.publishedAt) ||
              left.entries.id.localeCompare(right.entries.id),
          ),
        }
      }
      const next = Date.parse(response.data.at(-1)!.entries.publishedAt)
      if (!Number.isFinite(next) || (cursor && next + 1 >= Date.parse(cursor))) {
        throw new Error("邮件分页没有推进，无法确认最早未读文章，请重试")
      }
      // 重叠页尾一毫秒，补齐被倒序页截断的同时间组；超大组会因无进展显式失败。
      cursor = new Date(next + 1).toISOString()
    }
    throw new Error("未读邮件目录超过本次加载上限，请先按邮件订阅阅读后重试")
  }
}

export const oldestInboxCache = new OldestInboxCache()

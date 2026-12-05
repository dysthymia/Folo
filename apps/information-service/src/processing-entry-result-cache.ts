import { randomUUID } from "node:crypto"

import type { ProcessingEntryResultsResponse } from "./processing-api"
import type { Store } from "./store"

type CachedResults = {
  fingerprint: string
  version: string
  expiresAt: number
  response: ProcessingEntryResultsResponse
}
const resultsByStore = new WeakMap<Store, Map<string, CachedResults>>()

// 每个范围缓存轻量结果；外部写入、账号切换或期限边界都会使缓存失效。
export function cachedProcessingEntryResults(
  store: Store,
  knownVersion: string | undefined,
  build: () => ProcessingEntryResultsResponse,
  scope = "all",
): ProcessingEntryResultsResponse | { version: string; unchanged: true } {
  const now = Date.now()
  const fingerprint = store.readVersion()
  let scopes = resultsByStore.get(store)
  if (!scopes) {
    scopes = new Map()
    resultsByStore.set(store, scopes)
  }
  let cached = scopes.get(scope)
  if (!cached || cached.fingerprint !== fingerprint || now >= cached.expiresAt) {
    const response = build()
    const latest = store.automation.releases()[0]
    const hours =
      (latest
        ? store.automation.release(latest.version)?.global.attention?.nearDeadlineHours
        : undefined) ?? 48
    let expiresAt = Number.POSITIVE_INFINITY
    for (const result of response.results)
      for (const deadline of result.attention?.deadlines ?? []) {
        if (!deadline.at || deadline.status !== "known") continue
        const at = Date.parse(deadline.at)
        for (const boundary of [at - hours * 3_600_000, at])
          if (boundary > now) expiresAt = Math.min(expiresAt, boundary)
      }
    cached = { fingerprint, version: randomUUID(), expiresAt, response }
    cached.response = { ...response, version: cached.version }
    // 可视范围变化也有总量上限，不能让滚动历史变成永久缓存。
    if (!scopes.has(scope) && scopes.size >= 16) scopes.delete(scopes.keys().next().value!)
    scopes.set(scope, cached)
  }
  return knownVersion === cached.version
    ? { version: cached.version, unchanged: true }
    : cached.response
}

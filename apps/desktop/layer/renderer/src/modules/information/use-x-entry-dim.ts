import { xDimBodyProofInput, xStatusId } from "@follow/information-core"
import { useLocalActionStore } from "@follow/store/action/local-store"
import { usePublishedLocalFilterStore } from "@follow/store/action/published-local-filters"
import { entrySyncServices, useEntryStore } from "@follow/store/entry/store"
import type { EntryModel } from "@follow/store/entry/types"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { useEffect, useMemo } from "react"

import type { ProcessingEntryResult } from "./processing-entry-result-match"

type Original = Pick<EntryModel, "id" | "feedId" | "inboxHandle" | "url">

function isOriginalResult(entry: Original, result: ProcessingEntryResult) {
  return (
    entry.id === result.itemId &&
    !!entry.feedId &&
    !entry.inboxHandle &&
    result.sourceId === `feed/${entry.feedId}` &&
    (result.sourceKey === result.sourceId || result.sourceKey.startsWith("list/")) &&
    xStatusId(entry.url) !== null
  )
}

const pendingBodyIds = new Set<string>()

function enqueueXDimBody(id: string) {
  if (pendingBodyIds.has(id)) return
  pendingBodyIds.add(id)
  if (pendingBodyIds.size !== 1) return
  queueMicrotask(() => {
    // 普通时间线本身会预取部分正文；超出预取范围时只补当前有虚化证据的可见候选。
    const ids = [...pendingBodyIds]
    pendingBodyIds.clear()
    for (let i = 0; i < ids.length; i += 30) {
      void entrySyncServices.fetchEntryContentByStream(
        ids.slice(i, i + 30).filter((id) => !!useEntryStore.getState().data[id]),
      )
    }
  })
}

export function useIsXEntryDimmed(entryId: string, result: ProcessingEntryResult | null): boolean {
  const entry = useEntryStore((state) => state.data[entryId])
  const ownerId = useLocalActionStore((state) => (state.isHydrated ? state.ownerKey : null))
  const ruleMatches = usePublishedLocalFilterStore((state) => {
    const snapshot = state.snapshot
    if (!ownerId || snapshot?.ownerId !== ownerId || !result?.xDimMatches?.length) return false
    return snapshot.ruleSet.rules.some(
      (rule) =>
        rule.enabled &&
        result.xDimMatches?.some(
          (match) => match.ruleId === rule.id && match.ruleVersion === rule.version,
        ) &&
        rule.actions.some(
          (action) =>
            action.type === "local_filter" &&
            action.mode === "dim" &&
            action.reviewMedia === "x_post",
        ),
    )
  })
  const expected =
    ruleMatches && entry && result && isOriginalResult(entry, result)
      ? result.xDimBodyHash
      : undefined
  const proof =
    expected && entry ? xDimBodyProofInput({ ...entry, mediaLength: entry.media?.length }) : null
  useEffect(() => {
    if (expected && !proof) enqueueXDimBody(entryId)
  }, [entryId, expected, proof])
  // 局域网 HTTP 不提供 crypto.subtle；同样在本地计算 SHA-256，正文变化当帧重新核验。
  const hash = useMemo(() => (proof ? bytesToHex(sha256(utf8ToBytes(proof))) : null), [proof])
  return !!expected && hash === expected
}

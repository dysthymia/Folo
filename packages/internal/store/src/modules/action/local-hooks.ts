import type { TagAssessment } from "@follow/information-core"
import { useMutation } from "@tanstack/react-query"
import { useCallback, useEffect, useRef } from "react"

import type { GeneralMutationOptions } from "../../types"
import { useCollectionStore } from "../collection/store"
import { useEntryStore } from "../entry/store"
import { useFeedStore } from "../feed/store"
import { getSubscriptionByEntryId } from "../subscription/getter"
import { useSubscriptionStore } from "../subscription/store"
import { unreadSyncService } from "../unread/store"
import {
  getLocalActionSilenceEntryIds,
  getNewBlockedEntryIds,
  getPublishedLocalActionResult,
} from "./local-match"
import { localActionSyncService, useLocalActionStore } from "./local-store"
import { usePublishedLocalFilterStore } from "./published-local-filters"
import type { ActionItem } from "./store"

export const useLocalActionHydration = (ownerKey: string | null | undefined) => {
  useEffect(() => {
    localActionSyncService.hydrate(ownerKey ?? undefined)
  }, [ownerKey])
}

export function useLocalActionRules(): ActionItem[]
export function useLocalActionRules<T>(selector: (rules: ActionItem[]) => T): T
export function useLocalActionRules<T>(selector?: (rules: ActionItem[]) => T) {
  return useLocalActionStore((state) => (selector ? selector(state.rules) : state.rules))
}

export function useLocalActionRule(index: number): ActionItem | undefined
export function useLocalActionRule<T>(
  index: number,
  selector: (rule: ActionItem) => T,
): T | undefined
export function useLocalActionRule<T>(index: number, selector?: (rule: ActionItem) => T) {
  return useLocalActionStore((state) => {
    const rule = state.rules[index]
    if (!rule) return
    return selector ? selector(rule) : rule
  })
}

export const useLocalActionRevision = () => {
  const localRevision = useLocalActionStore((state) => state.revision)
  const publishedRevision = usePublishedLocalFilterStore((state) => state.revision)
  return localRevision + publishedRevision
}

// 规则发布、来源元数据和阅读状态变化后重新匹配，停用或删除动作立即恢复正常显示。
export const useIsEntryDimmedByLocalActions = (
  entryId: string,
  entryTags?: readonly TagAssessment[] | null,
): boolean => {
  useLocalActionRevision()
  useLocalActionStore((state) => ({ ownerKey: state.ownerKey, isHydrated: state.isHydrated }))
  const entry = useEntryStore((state) => state.data[entryId])
  useFeedStore((state) => state.feeds[entry?.feedId ?? ""])
  useSubscriptionStore(() => getSubscriptionByEntryId(entryId))
  useCollectionStore((state) => state.collections[entryId])
  return getPublishedLocalActionResult(entryId, entryTags).dimmed
}

export const useIsLocalActionDataDirty = () => useLocalActionStore((state) => state.isDirty)

// 按账户保留启用时间，只同步以后进入的条目；首次打开不会清空已有未读。
const localBlockReadStart = (owner: string) => {
  const now = Date.now()
  try {
    const key = `follow:local-block-read-since:${owner}`
    const saved = Number(localStorage.getItem(key))
    if (saved > 0 && saved <= now) return saved
    localStorage.setItem(key, String(now))
  } catch {
    // 私人浏览等不可写环境只在当前会话生效。
  }
  return now
}

export const useLocalActionSilenceProcessor = (syncBlockedOwner?: string) => {
  const localActionRevision = useLocalActionRevision()
  const blockedBatchRef = useRef<{ owner: string; since: number; queued: Set<string> } | null>(null)
  const entryIds = useEntryStore(
    useCallback(
      (state) => {
        void localActionRevision
        return Array.from(state.entryIdSet)
      },
      [localActionRevision],
    ),
  )

  useEffect(() => {
    void localActionRevision
    const readIds = getLocalActionSilenceEntryIds(entryIds)
    const local = useLocalActionStore.getState()
    if (syncBlockedOwner && local.isHydrated && local.ownerKey === syncBlockedOwner) {
      if (blockedBatchRef.current?.owner !== syncBlockedOwner) {
        blockedBatchRef.current = {
          owner: syncBlockedOwner,
          since: localBlockReadStart(syncBlockedOwner),
          queued: new Set(),
        }
      }
      const { since, queued } = blockedBatchRef.current
      const published = usePublishedLocalFilterStore.getState().snapshot
      const canBlock =
        local.rules.some((rule) => !rule.result.disabled && rule.result.block) ||
        (published?.ownerId === syncBlockedOwner &&
          published.ruleSet.rules.some(
            (rule) =>
              rule.enabled &&
              rule.actions.some(
                (action) => action.type === "local_filter" && action.mode === "block",
              ),
          ))
      if (canBlock) {
        for (const id of getNewBlockedEntryIds(entryIds, since, queued)) {
          queued.add(id)
          readIds.push(id)
        }
      }
    } else {
      blockedBatchRef.current = null
    }
    if (readIds.length) {
      // 使用现有的持久化交易队列，官方确认后同步到所有客户端。
      void unreadSyncService.queueEntriesAsRead(readIds)
    }
  }, [entryIds, localActionRevision, syncBlockedOwner])
}

export const useUpdateLocalActionsMutation = (options?: GeneralMutationOptions) =>
  useMutation({
    ...options,
    mutationFn: localActionSyncService.saveRules,
  })

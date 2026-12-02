import { useCallback, useState } from "react"

export const useManualTimelineRefresh = (
  refresh: () => void | Promise<void>,
  timelineIdentity: string,
) => {
  const [pending, setPending] = useState<{ identity: string; requests: symbol[] }>()
  const refetch = useCallback(async () => {
    const request = Symbol("manual-timeline-refresh")
    // 刷新状态只由显式操作创建，后台读取不能驱动按钮或滚动复位。
    setPending((current) => ({
      identity: timelineIdentity,
      requests: current?.identity === timelineIdentity ? [...current.requests, request] : [request],
    }))
    try {
      await refresh()
    } finally {
      // 切换范围后，旧请求结束不能清除新范围仍在执行的主动刷新。
      setPending((current) =>
        current?.identity === timelineIdentity
          ? { ...current, requests: current.requests.filter((value) => value !== request) }
          : current,
      )
    }
  }, [refresh, timelineIdentity])

  return {
    refetch,
    isRefreshing: pending?.identity === timelineIdentity && pending.requests.length > 0,
  }
}

export const shouldScrollTimelineToTopOnRefreshStateChange = ({
  wasRefreshing,
  isRefreshing,
}: {
  wasRefreshing: boolean
  isRefreshing: boolean
}) => !wasRefreshing && isRefreshing

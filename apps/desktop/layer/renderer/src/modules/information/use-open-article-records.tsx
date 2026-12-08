import { getEntry } from "@follow/store/entry/getter"
import { whoami } from "@follow/store/user/getters"
import { useWhoami } from "@follow/store/user/hooks"
import { nextFrame } from "@follow/utils/dom"
import { useCallback } from "react"
import { useTranslation } from "react-i18next"

import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { isLocalFoloHost } from "~/modules/ai-chat/local-provider"

import { ArticleRecordsPanel } from "./ArticleRecordsPanel"

export function useOpenArticleRecords(entryId: string, sourceKey?: string) {
  const { t } = useTranslation("app")
  const { present } = useModalStack()
  const label = t("processing.article_records.title")
  const available = typeof window !== "undefined" && isLocalFoloHost()
  const open = useCallback(
    (trigger?: HTMLElement) => {
      if (!available) return
      const owner = whoami()?.id
      if (!owner) return
      const focusTarget = trigger ?? document.activeElement
      const entry = getEntry(entryId)
      const source =
        sourceKey ??
        (entry?.inboxHandle
          ? `inbox/${entry.inboxHandle}`
          : entry?.feedId
            ? `feed/${entry.feedId}`
            : undefined)
      present({
        title: label,
        icon: <i className="i-mgc-time-cute-re" aria-hidden />,
        modalClassName: "w-[min(46rem,calc(100vw_-_2rem))]",
        modalContentClassName: "max-h-[75vh] overscroll-contain",
        content: () => <AccountArticleRecords owner={owner} id={entryId} sourceKey={source} />,
        onClose: () => {
          // 共享弹窗栈没有绑定触发元素，关闭后恢复当前列表行或阅读工具栏的焦点。
          nextFrame(() => {
            if (
              focusTarget instanceof HTMLElement &&
              focusTarget.isConnected &&
              document.activeElement === document.body
            )
              focusTarget.focus({ preventScroll: true })
          })
        },
      })
    },
    [available, entryId, label, present, sourceKey],
  )
  return { available, label, open }
}

function AccountArticleRecords({
  owner,
  id,
  sourceKey,
}: {
  owner: string
  id: string
  sourceKey?: string
}) {
  const account = useWhoami()
  const { t } = useTranslation("app")
  // 弹窗期间切换账号时立即卸载详情及在途查询，历史原文和模型回复均不留在新账号界面。
  if (owner !== account?.id)
    return <p role="alert">{t("processing.article_records.request_failed")}</p>
  return <ArticleRecordsPanel initial={{ id, sourceKey }} />
}

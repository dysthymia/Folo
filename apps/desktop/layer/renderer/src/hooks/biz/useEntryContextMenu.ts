import type { FeedViewType } from "@follow/constants"
import { useCallback, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import {
  MENU_ITEM_SEPARATOR,
  MenuItemSeparator,
  MenuItemText,
  useShowContextMenu,
} from "~/atoms/context-menu"
import { HIDE_ACTIONS_IN_ENTRY_CONTEXT_MENU, useEntryActions } from "~/hooks/biz/useEntryActions"
import { useFeedActions } from "~/hooks/biz/useFeedActions"
import { useContextMenu } from "~/hooks/common/useContextMenu"
import { copyToClipboardWithFeedback } from "~/lib/clipboard"
import { useOpenArticleRecords } from "~/modules/information/use-open-article-records"

export function useEntryContextMenu({
  entryId,
  view,
  feedId,
  sourceKey,
}: {
  entryId: string
  view: FeedViewType
  feedId: string
  sourceKey?: string
}) {
  const { t } = useTranslation("common")
  const showContextMenu = useShowContextMenu()
  const {
    available: recordsAvailable,
    label: recordsLabel,
    open: openRecords,
  } = useOpenArticleRecords(entryId, sourceKey)

  const actionConfigs = useEntryActions({ entryId, view })
  const feedItems = useFeedActions({ feedId, view, type: "entryList" })

  const [isContextMenuOpen, setIsContextMenuOpen] = useState(false)

  const buildMenuItems = useCallback(
    (trigger?: HTMLElement) => {
      return [
        ...actionConfigs.filter((item) => {
          if (item instanceof MenuItemSeparator) return true

          return !HIDE_ACTIONS_IN_ENTRY_CONTEXT_MENU.includes(item.id)
        }),
        ...(recordsAvailable
          ? [new MenuItemText({ label: recordsLabel, click: () => openRecords(trigger) })]
          : []),
        MENU_ITEM_SEPARATOR,
        ...feedItems.filter((item) => {
          if (item instanceof MenuItemSeparator) return true

          return item && !item.disabled
        }),
        MENU_ITEM_SEPARATOR,
        new MenuItemText({
          label: `${t("words.copy")}${t("space")}${t("words.entry")} ${t("words.id")}`,
          click: () => copyToClipboardWithFeedback(entryId),
        }),
      ]
    },
    [actionConfigs, feedItems, t, entryId, recordsAvailable, recordsLabel, openRecords],
  )

  const contextMenuProps = useContextMenu({
    onContextMenu: async (e) => {
      const $target = e.target as HTMLElement
      const selection = window.getSelection()
      if (selection) {
        const targetHasSelection =
          selection?.toString().length > 0 && $target.contains(selection?.anchorNode)
        if (targetHasSelection) {
          e.stopPropagation()
          return
        }
      }

      e.preventDefault()
      setIsContextMenuOpen(true)
      const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : undefined
      await showContextMenu(buildMenuItems(trigger), e)
      setIsContextMenuOpen(false)
    },
  })

  const openContextMenuAt = useCallback(
    async (x: number, y: number) => {
      const mouseEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      })
      // Delegate to the same onContextMenu handler
      // @ts-expect-error MouseEvent type alignment
      await contextMenuProps.onContextMenu?.(mouseEvent)
    },
    [contextMenuProps],
  )

  return useMemo(
    () => ({ contextMenuProps, isContextMenuOpen, openContextMenuAt }),
    [contextMenuProps, isContextMenuOpen, openContextMenuAt],
  )
}

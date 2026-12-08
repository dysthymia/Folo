import { ActionButton } from "@follow/components/ui/button/index.js"
import clsx from "clsx"
import { memo } from "react"

import { useRouteParams } from "~/hooks/biz/useRouteParams"
import { useNativeReader } from "~/modules/information/native-reader-context"
import { useOpenArticleRecords } from "~/modules/information/use-open-article-records"

import { EntryHeaderActions } from "../../../actions/header-actions"
import { MoreActions } from "../../../actions/more-actions"
import { useEntryHeaderContext } from "./context"

function EntryHeaderActionsContainerImpl({ isSmallWidth }: { isSmallWidth?: boolean }) {
  const { entryId } = useEntryHeaderContext()
  const { view } = useRouteParams()
  const target = useNativeReader()?.target
  const { available, label, open } = useOpenArticleRecords(
    entryId,
    target?.kind === "entry" && target.entryId === entryId ? target.sourceKey : undefined,
  )

  return (
    <div className={clsx("relative flex shrink-0 items-center justify-end gap-2")}>
      {!isSmallWidth && <EntryHeaderActions entryId={entryId} view={view} />}
      {available && (
        <ActionButton
          tooltip={label}
          aria-label={label}
          aria-haspopup="dialog"
          icon={<i className="i-mgc-time-cute-re" aria-hidden />}
          onClick={(event) => open(event.currentTarget)}
        />
      )}
      <MoreActions entryId={entryId} view={view} showMainAction={isSmallWidth} />
    </div>
  )
}

export const EntryHeaderActionsContainer = memo(EntryHeaderActionsContainerImpl)

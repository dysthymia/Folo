import { ScrollArea } from "@follow/components/ui/scroll-area/index.js"
import { useIsEntryStarred } from "@follow/store/collection/hooks"
import { useEntry } from "@follow/store/entry/hooks"
import { cn } from "@follow/utils/utils"
import type { ComponentProps } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useLocation, useSearchParams } from "react-router"

import { Focusable } from "~/components/common/Focusable"
import { HotkeyScope } from "~/constants"
import { readableContentMaxWidthClassName } from "~/constants/ui"
import { useRenderStyle } from "~/hooks/biz/useRenderStyle"
import { EntryContent } from "~/modules/entry-content/components/entry-content"
import { EntryScrollingAndNavigationHandler } from "~/modules/entry-content/components/entry-content/EntryScrollingAndNavigationHandler"
import { WrappedElementProvider } from "~/providers/wrapped-element-provider"

import { ContentRoundupArticle } from "./ContentRoundupArticle"
import { ContentStoryArticle } from "./ContentStoryArticle"
import { isContentRoundup } from "./generated-feed-identity"
import { GeneratedEntryControls } from "./GeneratedEntryControls"
import { InformationIntegration } from "./InformationIntegration"
import { useNativeReader } from "./native-reader-context"
import { storyReaderLocation } from "./reader-target"
import { ResearchPanel } from "./ResearchPanel"
import { StoryDigestPanel } from "./StoryDigestPanel"
import { StoryReadingActions } from "./StoryReadingActions"

/** 原文仍由原生内容布局渲染，Story 使用同一阅读焦点和滚动命令。 */
export function NativeReaderContent({
  entryId,
  className,
}: {
  entryId: string
  className?: string
}) {
  const reader = useNativeReader()
  if (reader?.target?.kind === "story")
    return <NativeStoryContent key={`${reader.owner}:${reader.storyId}`} className={className} />
  return <NativeOriginalReaderContent entryId={entryId} className={className} />
}

function NativeOriginalReaderContent({
  entryId,
  className,
}: {
  entryId: string
  className?: string
}) {
  const reader = useNativeReader()
  const syncOriginalState = reader?.syncOriginalState
  const { t } = useTranslation("app")
  const entry = useEntry(entryId, (entry) => ({ read: entry.read }))
  const starred = useIsEntryStarred(entryId)
  const exists = !!entry
  useEffect(() => {
    // 深链正文不依赖虚拟行挂载，原生工具栏和快捷键的 SDK 变更也更新冻结投影。
    if (exists && entryId) syncOriginalState?.({ kind: "entry", entryId })
  }, [entryId, exists, entry?.read, starred, syncOriginalState])
  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      {reader?.active &&
        !reader.nativeTimeline &&
        reader.entryState &&
        reader.entryState.status !== "ready" && (
          <p role="status" className="border-b px-4 py-2 text-xs text-text-secondary">
            {t(`processing.reader.entry_${reader.entryState.status}`)}
            {reader.entryState.reason && ` · ${reader.entryState.reason}`}
          </p>
        )}
      {reader?.active && reader.selected?.kind === "entry" && reader.selected.inputSeq !== null && (
        <GeneratedEntryControls inputSeq={reader.selected.inputSeq} />
      )}
      <EntryContent entryId={entryId} className="min-h-0 flex-1" />
    </div>
  )
}

function NativeStoryContent({ className }: { className?: string }) {
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const reader = useNativeReader()
  const { t } = useTranslation("app")
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const animationRef =
    useRef<
      ComponentProps<typeof EntryScrollingAndNavigationHandler>["scrollAnimationRef"]["current"]
    >(null)
  const renderStyle = useRenderStyle()
  const [tools, setTools] = useState(false)
  const [displayedRevision, setDisplayedRevision] = useState<number>()
  const acknowledgedStoryRevisionRef = useRef<number>(undefined)
  const acknowledgedRoundupRevisionRef = useRef<number>(undefined)
  const storyId = reader?.storyId
  const mutationTarget = reader?.mutationTarget
  const roundup = !!storyId && isContentRoundup(storyId)
  const listRevision = reader?.selected?.kind === "story" ? reader.selected.revision : undefined
  const confirmRoundupRead = useCallback(
    (revision: number, bodyRead?: boolean) => {
      const target = reader?.mutationTarget
      if (
        !reader?.active ||
        acknowledgedRoundupRevisionRef.current === revision ||
        target?.kind !== "story" ||
        target.storyId !== storyId
      )
        return
      // 深链正文和读态可并行完成；等待读态后，只确认实际展示的版本一次。
      acknowledgedRoundupRevisionRef.current = revision
      // Prefer the receipt that accompanies this body over a potentially older list snapshot.
      const read =
        bodyRead ??
        (reader.deepState?.revision === revision
          ? reader.deepState.read
          : listRevision === revision && reader.selected?.read)
      if (!read) void reader.mutateItem({ ...target, revision }, { read: true })
    },
    [reader, storyId, listRevision],
  )
  const confirmRead = useCallback((revision: number) => setDisplayedRevision(revision), [])
  useEffect(() => {
    const target = mutationTarget
    if (
      displayedRevision === undefined ||
      acknowledgedStoryRevisionRef.current === displayedRevision ||
      target?.kind !== "story" ||
      target.storyId !== storyId ||
      !reader?.active
    )
      return
    // 正文可先于深链读态返回；等目标就绪后确认已展示版本，不依赖列表或分页。
    acknowledgedStoryRevisionRef.current = displayedRevision
    if (!reader.selectedRead)
      void reader.mutateItem({ ...target, revision: displayedRevision }, { read: true })
  }, [displayedRevision, reader, storyId, mutationTarget])
  if (!reader?.storyId) return null
  const link = reader.deepState?.link
  return (
    <Focusable
      scope={HotkeyScope.EntryRender}
      className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden @container", className)}
    >
      {/* Story 切换时重置触底状态，避免下一篇沿用上一条的滚动导航状态。 */}
      <EntryScrollingAndNavigationHandler
        entryId={`story:${reader.storyId}`}
        scrollerRef={scrollRef}
        scrollAnimationRef={animationRef}
      />
      <ScrollArea.ScrollArea
        focusable
        mask={false}
        flex
        rootClassName="min-h-0 flex-1"
        ref={scrollRef}
      >
        <WrappedElementProvider boundingDetection>
          {/* 为原生固定工具栏保留足够起始间距，避免首行标题被遮挡。 */}
          <div
            className={cn(readableContentMaxWidthClassName, "mx-auto mb-32 mt-20 px-4")}
            style={renderStyle}
          >
            {roundup ? (
              <ContentRoundupArticle
                storyId={reader.storyId}
                // 独立页由正文接口取最新版本，深链读态返回不应取消已开始的正文请求。
                listRevision={
                  reader.standalone ? undefined : (reader.deepState?.revision ?? listRevision)
                }
                onReady={confirmRoundupRead}
              />
            ) : reader.storyId.startsWith("cts_") ? (
              <ContentStoryArticle
                storyId={reader.storyId}
                revision={listRevision}
                onReady={confirmRead}
              />
            ) : link?.kind === "merged" ? (
              <Link
                className="text-accent underline"
                to={storyReaderLocation(pathname, params, link.mergedInto)}
              >
                {t("processing.generated.choose")}
              </Link>
            ) : link?.kind === "split" ? (
              // 完全拆回原文时没有子综述，也必须展示明确的材料去向。
              <StoryReadingActions
                storyId={reader.storyId}
                unavailable
                resolution={link}
                storyPath={(id) => storyReaderLocation(pathname, params, id)}
              />
            ) : (
              <StoryDigestPanel
                storyId={reader.storyId}
                storyTitle={reader.selected?.title}
                revision={listRevision}
                embedded
                onReady={confirmRead}
              />
            )}
            {!roundup && !reader.storyId.startsWith("cts_") && (
              <button
                className="mt-5 text-xs text-text-secondary"
                onClick={() => setTools((previous) => !previous)}
              >
                {t("processing.generated.tools")}
              </button>
            )}
            {tools && (
              <div className="mt-3 space-y-4">
                <InformationIntegration storyId={reader.storyId} />
                <ResearchPanel
                  target={{ kind: "story", storyId: reader.storyId }}
                  targetTitle={reader.selected?.title ?? ""}
                />
              </div>
            )}
          </div>
        </WrappedElementProvider>
      </ScrollArea.ScrollArea>
    </Focusable>
  )
}

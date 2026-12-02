import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from "@follow/components/ui/popover/index.js"
import { useWhoami } from "@follow/store/user/hooks"
import type { SyntheticEvent } from "react"
import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"

import type { ContentStorySummary } from "~/modules/information/content-stories-cache"
import type { ContentStoryDigest } from "~/modules/information/content-stories-client"
import { loadContentStory, useContentStory } from "~/modules/information/content-stories-client"

const stopEntryNavigation = (event: SyntheticEvent) => event.stopPropagation()
// 按钮位于文章链接内，只停止冒泡仍会触发浏览器默认导航。
const preventEntryNavigation = (event: SyntheticEvent) => {
  event.preventDefault()
  event.stopPropagation()
}
// 只开放原文 HTTP 链接，模型返回的文本和引用绝不按 HTML 或脚本执行。
const originalUrl = (value: string | null) =>
  value && /^https?:\/\//iu.test(value) ? value : undefined

/** 综述与原文保持独立，展开只读取已自动生成的文本，不提供手工生成入口。 */
export function ContentStoryBadge({ entryId, visible }: { entryId: string; visible: boolean }) {
  const story = useContentStory(entryId, visible)
  const owner = useWhoami()?.id
  const { t } = useTranslation("app")
  const headingId = useId()
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [entryId, owner, story?.id])
  if (!story) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="rounded bg-fill-secondary px-1.5 py-0.5 text-[10px] leading-3 text-text-secondary transition-colors hover:bg-fill-tertiary focus-visible:outline focus-visible:outline-accent"
          aria-label={t("content_stories.open", { count: story.sourceCount })}
          onClick={(event) => {
            preventEntryNavigation(event)
            // 取消默认事件也会阻止 Radix 自动切换，显式切换以保留点击和键盘激活。
            setOpen((value) => !value)
          }}
          onDoubleClick={preventEntryNavigation}
          onAuxClick={preventEntryNavigation}
          onPointerDown={stopEntryNavigation}
          onKeyDown={stopEntryNavigation}
          // 外层文章行在 touchend 也会导航，触摸事件必须独立隔离。
          onTouchStart={stopEntryNavigation}
          onTouchEnd={stopEntryNavigation}
        >
          {t("content_stories.badge", { count: story.sourceCount })}
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={headingId}
        align="start"
        side="bottom"
        collisionPadding={8}
        // 沿当前可用高度滚动，窄窗口也保留标题、关闭和原文入口。
        className="max-h-[min(36rem,var(--radix-popover-content-available-height))] w-[30rem] max-w-[calc(100vw-2rem)] overflow-y-auto p-3 text-xs"
        onClick={stopEntryNavigation}
        onDoubleClick={stopEntryNavigation}
        onAuxClick={stopEntryNavigation}
        onPointerDown={stopEntryNavigation}
        onKeyDown={stopEntryNavigation}
        onTouchStart={stopEntryNavigation}
        onTouchEnd={stopEntryNavigation}
      >
        <div className="mb-3 flex items-start gap-3">
          <h3 id={headingId} className="min-w-0 flex-1 break-words text-sm font-semibold">
            {story.title}
          </h3>
          <PopoverClose asChild>
            <button type="button" className="shrink-0 text-text-secondary hover:text-text">
              {t("content_stories.close")}
            </button>
          </PopoverClose>
        </div>
        {open && (
          <ContentStoryPanel
            key={`${owner}:${story.id}:${story.revision}:${story.status}`}
            story={story}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

/** 面板按账号、综述和版本重新挂载，旧请求在收起或身份切换后不能发布结果。 */
export function ContentStoryPanel({ story }: { story: ContentStorySummary }) {
  const owner = useWhoami()?.id
  const { t } = useTranslation("app")
  const [digest, setDigest] = useState<ContentStoryDigest | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    setDigest(null)
    setFailed(false)
    if (!owner || story.status !== "ready") return
    const controller = new AbortController()
    void loadContentStory(story.id, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return
        if (response.id !== story.id) throw new Error("Changed content story")
        setDigest(response)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [owner, story.id, story.revision, story.status, retry])

  if (story.status === "failed")
    return (
      <p role="alert" className="text-red">
        {t("content_stories.failed")}
      </p>
    )
  if (story.status === "pending" || story.status === "running")
    return (
      <p role="status" className="text-text-secondary">
        {t(story.status === "pending" ? "content_stories.queued" : "content_stories.running")}
      </p>
    )
  if (failed)
    return (
      <div role="alert" className="space-y-2">
        <p className="text-red">{t("content_stories.load_failed")}</p>
        <button
          type="button"
          className="text-accent underline"
          onClick={() => setRetry((value) => value + 1)}
        >
          {t("content_stories.retry")}
        </button>
      </div>
    )
  if (!digest)
    return (
      <p role="status" className="text-text-secondary">
        {t("content_stories.loading")}
      </p>
    )
  return (
    <div className="space-y-4">
      <div className="space-y-3">
        {digest.sentences.map((sentence) => (
          <div key={sentence.id}>
            <p className="whitespace-pre-line break-words leading-relaxed">{sentence.text}</p>
            {sentence.citations.length > 0 && (
              <details className="mt-1 text-text-secondary">
                <summary className="cursor-button">
                  {t("content_stories.citations", { count: sentence.citations.length })}
                </summary>
                <ul className="mt-2 space-y-2">
                  {sentence.citations.map((citation, index) => (
                    <li key={`${citation.itemId}:${index}`}>
                      {originalUrl(citation.url) ? (
                        <a
                          className="text-accent underline"
                          href={originalUrl(citation.url)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {citation.title}
                        </a>
                      ) : (
                        <span>{citation.title}</span>
                      )}
                      <blockquote className="mt-1 whitespace-pre-line break-words border-l border-fill pl-2">
                        {citation.quote}
                      </blockquote>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        ))}
      </div>
      <div className="border-t border-fill pt-3">
        <h4 className="mb-2 font-medium">
          {t("content_stories.sources", { count: digest.sources.length })}
        </h4>
        <ul className="space-y-2 text-text-secondary">
          {digest.sources.map((source) => (
            <li key={`${source.sourceKey}:${source.id}`} className="break-words">
              {originalUrl(source.url) ? (
                <a
                  className="text-accent underline"
                  href={originalUrl(source.url)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {source.title}
                </a>
              ) : (
                source.title
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

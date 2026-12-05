import { useWhoami } from "@follow/store/user/hooks"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { ContentStoryDigest } from "./content-stories-client"
import { loadContentStory, restoreContentStorySource } from "./content-stories-client"

// 引用地址必须为网页 URL；模型文本始终作为 React 文本节点，绝不注入 HTML。
const originalUrl = (value: string | null) =>
  value && /^https?:\/\//iu.test(value) ? value : undefined

/** 已发布综述使用正常阅读版面，正文、原文引用和纠错都绑定实际展示的修订。 */
export function ContentStoryArticle({
  storyId,
  revision,
  onReady,
}: {
  storyId: string
  revision?: number
  onReady?: (revision: number) => void
}) {
  const owner = useWhoami()?.id
  const { t } = useTranslation("app")
  const [digest, setDigest] = useState<ContentStoryDigest | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [restored, setRestored] = useState<string[]>([])
  const [restoring, setRestoring] = useState<string | null>(null)
  const [restoreFailed, setRestoreFailed] = useState(false)
  const readyRef = useRef(onReady)
  readyRef.current = onReady
  const restoreRef = useRef<AbortController | null>(null)
  useEffect(() => {
    setDigest(null)
    setFailed(false)
    setRestored([])
    setRestoring(null)
    setRestoreFailed(false)
    if (!owner) return
    const controller = new AbortController()
    void loadContentStory(storyId, controller.signal, revision)
      .then((response) => {
        if (controller.signal.aborted) return
        if (response.id !== storyId || (revision && response.revision !== revision))
          throw new Error("Changed published content story")
        setDigest(response)
        readyRef.current?.(response.revision)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      restoreRef.current?.abort()
    }
  }, [owner, storyId, revision, retry])
  const restore = async (itemId: string) => {
    if (!digest || restoring) return
    const controller = new AbortController()
    restoreRef.current = controller
    setRestoring(itemId)
    setRestoreFailed(false)
    try {
      await restoreContentStorySource(storyId, itemId, digest.revision, controller.signal)
      if (!controller.signal.aborted) setRestored((previous) => [...previous, itemId])
    } catch {
      if (!controller.signal.aborted) setRestoreFailed(true)
    } finally {
      if (!controller.signal.aborted) setRestoring(null)
    }
  }
  if (failed)
    return (
      <div role="alert" className="space-y-2">
        <p className="text-red">{t("content_stories.load_failed")}</p>
        <button type="button" className="text-accent underline" onClick={() => setRetry(retry + 1)}>
          {t("content_stories.retry")}
        </button>
      </div>
    )
  if (!digest) return <p role="status">{t("content_stories.loading")}</p>
  return (
    <article className="space-y-7" data-content-story={storyId}>
      <header className="space-y-3">
        <h1 className="break-words text-2xl font-semibold leading-tight">{digest.title}</h1>
        <p className="text-sm text-text-secondary">{t("content_stories.text_only")}</p>
      </header>
      <div className="space-y-5">
        {digest.sentences.map((sentence) => (
          <section key={sentence.id} className="space-y-2">
            <p className="whitespace-pre-line break-words leading-relaxed">{sentence.text}</p>
            {sentence.citations.length > 0 && (
              <details className="text-sm text-text-secondary">
                <summary className="cursor-button">
                  {t("content_stories.citations", { count: sentence.citations.length })}
                </summary>
                <ul className="mt-3 space-y-3">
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
                        citation.title
                      )}
                      <blockquote
                        cite={originalUrl(citation.url)}
                        className="mt-1 whitespace-pre-line break-words border-l border-fill pl-3"
                      >
                        {citation.quote}
                      </blockquote>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
        ))}
      </div>
      <section className="space-y-3 border-t border-fill pt-5">
        <h2 className="text-lg font-medium">
          {t("content_stories.sources", { count: digest.sources.length })}
        </h2>
        {restoreFailed && (
          <p role="alert" className="text-sm text-red">
            {t("content_stories.restore_failed")}
          </p>
        )}
        <ul className="space-y-4 text-sm">
          {digest.sources.map((source) => (
            <li key={`${source.sourceKey}:${source.id}`} className="flex items-start gap-3">
              <span className="min-w-0 flex-1 break-words">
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
              </span>
              <button
                type="button"
                disabled={!!restoring || restored.includes(source.id)}
                className="shrink-0 text-accent disabled:text-text-secondary"
                onClick={() => void restore(source.id)}
              >
                {t(
                  restored.includes(source.id)
                    ? "content_stories.restored"
                    : restoring === source.id
                      ? "content_stories.restoring"
                      : "content_stories.restore",
                )}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </article>
  )
}

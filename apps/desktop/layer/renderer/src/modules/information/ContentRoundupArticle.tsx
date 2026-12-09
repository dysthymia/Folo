import { usePrefetchEntryDetail } from "@follow/store/entry/hooks"
import { useWhoami } from "@follow/store/user/hooks"
import { isBizId } from "@follow/utils/utils"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { localAutomationChanged } from "~/modules/action/local-automation-events"
import { EntryContentForPreview } from "~/modules/entry-content/EntryContentForPreview"

import type { ContentRoundup } from "./content-roundups-client"
import { loadContentRoundup } from "./content-roundups-client"

type RoundupSource = ContentRoundup["sources"][number]
type DetailState = { key: string; roundup: ContentRoundup } | { key: string; failed: true }

// 使用标准 URL 解析并明确允许网页协议；简介始终作为纯文本显示。
function externalOriginal(value: string | null) {
  if (!value) return
  try {
    const url = new URL(value)
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password)
      return url.href
  } catch {
    // 无效外链不阻断使用站内预览。
  }
}

function OriginalPreview({ source }: { source: RoundupSource }) {
  const { t } = useTranslation("app")
  // 只读取官方详情，不导航原文列表、不调用标读；缺外链的邮箱条目也可预览。
  const { data, isPending, refetch } = usePrefetchEntryDetail(
    source.id,
    source.sourceKey.startsWith("inbox/"),
  )
  if (isPending)
    return <p className="text-sm text-text-secondary">{t("processing.roundup.original_loading")}</p>
  if (!data)
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p className="text-red">{t("processing.roundup.original_unavailable")}</p>
        <button type="button" className="text-accent underline" onClick={() => void refetch()}>
          {t("content_stories.retry")}
        </button>
      </div>
    )
  return <EntryContentForPreview entryId={source.id} compact />
}

function RoundupSourceItem({
  source,
  dates,
  grouped,
  duplicates,
}: {
  source: RoundupSource
  dates: Intl.DateTimeFormat
  grouped: boolean
  duplicates?: RoundupSource[]
}) {
  const { t } = useTranslation("app")
  const previewId = useId()
  const [expanded, setExpanded] = useState(false)
  const href = externalOriginal(source.url)
  const showPreview = !href && isBizId(source.id)
  const date = new Date(source.publishedAt)
  const Heading = grouped ? "h3" : "h2"
  return (
    <li className="space-y-2 border-t border-fill py-4">
      <Heading className="break-words text-base font-semibold">
        {source.title || t("processing.roundup.untitled")}
      </Heading>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-text-secondary">
        {/* 未核对的读态保持空白；标记仅反映该原文的状态。 */}
        {source.read === false && (
          <span
            aria-label={t("processing.reader.unread")}
            role="img"
            className="size-1.5 rounded-full bg-blue"
          />
        )}
        <span>{source.sourceTitle || t("processing.roundup.unknown_source")}</span>
        {Number.isFinite(date.getTime()) && (
          <time dateTime={source.publishedAt}>{dates.format(date)}</time>
        )}
        {/* 标签跟随对应原文的发布时间，在窄栏内自然换行。 */}
        {source.labels.length > 0 && (
          <span
            role="group"
            aria-label={t("semantic.tags.label")}
            className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1"
          >
            {source.labels.map((label) => (
              <span
                key={label.id}
                className="max-w-full rounded bg-fill-secondary px-1.5 py-0.5 leading-4 [overflow-wrap:anywhere]"
              >
                {label.name}
              </span>
            ))}
          </span>
        )}
      </div>
      {source.highlight && source.highlight !== source.description && (
        <blockquote className="border-l-2 border-accent pl-3 text-sm">
          {source.highlight}
        </blockquote>
      )}
      {source.description && (
        <p className="whitespace-pre-line break-words text-sm leading-relaxed text-text-secondary">
          {source.description}
        </p>
      )}
      {href ? (
        <a
          className="inline-block text-sm text-accent underline"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("processing.roundup.open_original")}
        </a>
      ) : showPreview ? (
        <>
          <button
            type="button"
            className="text-sm text-accent underline"
            aria-controls={previewId}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(
              expanded ? "processing.roundup.close_preview" : "processing.roundup.preview_original",
            )}
          </button>
          <div id={previewId} hidden={!expanded} className="border-l border-fill pl-4">
            {expanded && <OriginalPreview source={source} />}
          </div>
        </>
      ) : null}
      {duplicates && (
        <details className="text-sm">
          <summary className="cursor-pointer text-accent">
            {t("processing.roundup.duplicate_sources", { count: duplicates.length })}
          </summary>
          <RoundupSourceList sources={duplicates} dates={dates} grouped />
        </details>
      )}
    </li>
  )
}

function RoundupSourceList({
  sources,
  dates,
  grouped = false,
  duplicates,
}: {
  sources: RoundupSource[]
  dates: Intl.DateTimeFormat
  grouped?: boolean
  duplicates?: Map<string, RoundupSource[]>
}) {
  return (
    <ul className="m-0 list-none p-0" role="list">
      {sources.map((source) => (
        <RoundupSourceItem
          key={`${source.sourceKey}:${source.id}`}
          source={source}
          dates={dates}
          grouped={grouped}
          duplicates={duplicates?.get(source.id)}
        />
      ))}
    </ul>
  )
}

function groupRoundupSources(sources: RoundupSource[]) {
  // 分组顺序取服务器列表里的首次出现位置；组内保留服务器顺序，不再按日期重排。
  const groups = new Map<string | null, RoundupSource[]>()
  for (const source of sources) {
    const section = source.section?.trim() || null
    const group = groups.get(section)
    if (group) group.push(source)
    else groups.set(section, [source])
  }
  // 「其他资料」是兼容旧成员的展示分组，不计入有意义的小标题数量。
  const hasNamedAngle = groups.size > 1 && sources.some((s) => s.readingKind && s.section?.trim())
  return hasNamedAngle || groups.size - Number(groups.has(null)) >= 2 ? Array.from(groups) : null
}

/** 汇总按篇展示来源资料，不经过写作、文章纠错或成员读态接口。 */
export function ContentRoundupArticle({
  storyId,
  listRevision,
  onReady,
}: {
  storyId: string
  listRevision?: number
  onReady: (revision: number, read?: boolean) => void
}) {
  const owner = useWhoami()?.id
  const { t, i18n } = useTranslation("app")
  // 同一页的成员共用当前语言的日期格式器，大主题也只初始化一次。
  const dates = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" }),
    [i18n.resolvedLanguage],
  )
  const [requestVersion, setRequestVersion] = useState(0)
  const [state, setState] = useState<DetailState | null>(null)
  const lastLoadedRef = useRef<{ scope: string; roundup: ContentRoundup } | null>(null)
  // 在渲染阶段隔离旧账号、旧条目和旧请求；之后尽快取消未完成的请求。
  const key = JSON.stringify([owner, storyId, listRevision, requestVersion])
  const current = state?.key === key ? state : null
  const roundup = current && "roundup" in current ? current.roundup : null
  const sources = roundup?.sources
  const { articles, duplicates } = useMemo(() => {
    // 仅折叠服务端指定且确实可见的代表来源；每份重复报道保留打开原文的入口。
    const members = sources ?? []
    const visible = new Set(
      members.filter((source) => !source.duplicateOf).map((source) => source.id),
    )
    const duplicates = new Map<string, RoundupSource[]>()
    const articles = members.filter((source) => {
      const keeper = source.duplicateOf
      if (!keeper || !visible.has(keeper)) return true
      const related = duplicates.get(keeper) ?? []
      related.push(source)
      duplicates.set(keeper, related)
      return false
    })
    return { articles, duplicates }
  }, [sources])
  // 已读卡重开时，先呈现本次新增；低信息反应可展开，独立分析保留自己的时间线入口。
  const { updates, primary, related, reactions } = useMemo(() => {
    const updates: RoundupSource[] = [],
      primary: RoundupSource[] = [],
      related: RoundupSource[] = [],
      reactions: RoundupSource[] = []
    for (const source of articles) {
      if (source.importantUpdate) updates.push(source)
      else if (source.related) related.push(source)
      else if (source.readingKind === "reaction" || source.readingKind === "context")
        reactions.push(source)
      else primary.push(source)
    }
    return { updates, primary, related, reactions }
  }, [articles])
  const groups = useMemo(() => groupRoundupSources(primary), [primary])
  useEffect(() => {
    const reload = () => setRequestVersion((previous) => previous + 1)
    window.addEventListener(localAutomationChanged, reload)
    window.addEventListener("processing-reading-invalidated", reload)
    return () => {
      window.removeEventListener(localAutomationChanged, reload)
      window.removeEventListener("processing-reading-invalidated", reload)
    }
  }, [])
  useEffect(() => {
    if (!owner) return
    const scope = JSON.stringify([owner, storyId, requestVersion])
    // A toolbar receipt may fill in the revision of the body that just finished loading.
    if (
      lastLoadedRef.current?.scope === scope &&
      lastLoadedRef.current.roundup.revision === listRevision
    ) {
      setState({ key, roundup: lastLoadedRef.current.roundup })
      return
    }
    lastLoadedRef.current = null
    const controller = new AbortController()
    void loadContentRoundup(storyId, controller.signal, owner)
      .then((roundup) => {
        if (controller.signal.aborted) return
        if (roundup.id !== storyId) throw new Error("Mismatched content roundup")
        lastLoadedRef.current = { scope, roundup }
        setState({ key, roundup })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ key, failed: true })
      })
    return () => controller.abort()
  }, [owner, key, storyId, listRevision, requestVersion])
  useEffect(() => {
    // 成功内容提交给 React 后才能确认已展示的修订，失败和取消不写回回执。
    if (roundup?.readerState) onReady(roundup.revision, roundup.readerState.read)
    else if (roundup) onReady(roundup.revision)
  }, [roundup, onReady])
  if (!owner) return null
  if (current && "failed" in current)
    return (
      <div className="space-y-2">
        <p role="alert" className="text-red">
          {t("processing.roundup.load_failed")}
        </p>
        <button
          type="button"
          className="text-accent underline"
          onClick={() => setRequestVersion((previous) => previous + 1)}
        >
          {t("content_stories.retry")}
        </button>
      </div>
    )
  if (!roundup) return <p className="text-text-secondary">{t("processing.roundup.loading")}</p>
  return (
    <article className="space-y-5" data-content-roundup={roundup.id}>
      <header className="space-y-2">
        <p className="text-sm font-medium text-text-secondary">{t("processing.roundup.title")}</p>
        <h1 className="break-words text-2xl font-semibold leading-tight">{roundup.title}</h1>
        <p className="text-sm text-text-secondary">
          {t("processing.roundup.material_count", { count: roundup.sources.length })}
        </p>
      </header>
      {updates.length > 0 && (
        <section>
          <h2 className="text-lg font-semibold">{t("processing.roundup.new_facts")}</h2>
          <RoundupSourceList sources={updates} dates={dates} duplicates={duplicates} grouped />
        </section>
      )}
      {groups
        ? groups.map(([section, entries]) => (
            <section key={section === null ? "other" : `section:${section}`}>
              <h2 className="mb-2 break-words text-lg font-semibold">
                {section ?? t("processing.roundup.other_materials")}
              </h2>
              <RoundupSourceList sources={entries} dates={dates} duplicates={duplicates} grouped />
            </section>
          ))
        : primary.length > 0 && (
            <RoundupSourceList sources={primary} dates={dates} duplicates={duplicates} />
          )}
      {related.length > 0 && (
        <section>
          <h2 className="text-lg font-semibold">{t("processing.roundup.related_analysis")}</h2>
          <RoundupSourceList sources={related} dates={dates} duplicates={duplicates} grouped />
        </section>
      )}
      {reactions.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">
            {t("processing.roundup.reactions", { count: reactions.length })}
          </summary>
          <RoundupSourceList sources={reactions} dates={dates} duplicates={duplicates} grouped />
        </details>
      )}
    </article>
  )
}

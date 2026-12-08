import { hasSensitiveArticleUrl } from "@follow/information-core"
import type { FormEvent } from "react"
import { useEffect, useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import type {
  ArticleRecord,
  ArticleRecordEntry,
  ArticleRecordQuery,
  ArticleRecordsResult,
} from "./article-record-client"
import { loadArticleRecords } from "./article-record-client"

type Lookup = { query: ArticleRecordQuery; matches?: ArticleRecordEntry[] }
type LookupResult = { lookup: Lookup; data: ArticleRecordsResult | null }

const sameEntry = (entry: ArticleRecordEntry, other: ArticleRecordEntry) =>
  entry.id === other.id && entry.sourceKey === other.sourceKey

type SearchError = "invalid_search" | "sensitive_link"

function parseSearch(input: string): ArticleRecordQuery | SearchError {
  const value = input.trim()
  if (!value) return "invalid_search"
  const url = URL.canParse(value) ? new URL(value) : null
  if (url) {
    if (!/^https?:\/\//iu.test(value)) return "invalid_search"
    if (hasSensitiveArticleUrl(url)) return "sensitive_link"
    // 片段只定位页内位置，查询文章身份时不发送片段中的内容。
    url.hash = ""
    return { url: url.href }
  }
  return value.length > 300 || /[\s/:?#]/u.test(value) ? "invalid_search" : { id: value }
}

export function ArticleRecordsPanel({ initial }: { initial: ArticleRecordQuery }) {
  const { t, i18n } = useTranslation("app")
  const inputId = useId()
  const [input, setInput] = useState("id" in initial ? initial.id : initial.url)
  const [lookup, setLookup] = useState<Lookup>({ query: initial })
  const [result, setResult] = useState<LookupResult | null>(null)
  const [searchError, setSearchError] = useState<SearchError | null>(null)
  const language = i18n.resolvedLanguage
  const dateFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        dateStyle: "medium",
        timeStyle: "medium",
      }),
    [language],
  )

  useEffect(() => {
    const request = new AbortController()
    // 查询只在弹窗内发起，切换条目或关闭时取消，避免旧来源的响应覆盖当前结果。
    void loadArticleRecords(lookup.query, request.signal).then(
      (data) => {
        if (!request.signal.aborted) setResult({ lookup, data })
      },
      () => {
        if (!request.signal.aborted) setResult({ lookup, data: null })
      },
    )
    return () => request.abort()
  }, [lookup])

  const response = result?.lookup === lookup ? result : null
  const data = response?.data
  const matches = lookup.matches ?? data?.entries ?? []
  const selected = data?.selected

  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const query = parseSearch(input)
    setSearchError(typeof query === "string" ? query : null)
    if (typeof query !== "string") setLookup({ query })
  }

  return (
    <div className="space-y-4">
      <form onSubmit={search} className="space-y-1.5">
        <label htmlFor={inputId} className="block font-medium">
          {t("processing.article_records.search_label")}
        </label>
        <div className="flex items-center gap-2">
          <input
            id={inputId}
            type="search"
            value={input}
            maxLength={4096}
            onChange={(event) => {
              setInput(event.target.value)
              setSearchError(null)
            }}
            aria-invalid={searchError ? true : undefined}
            aria-describedby={searchError ? `${inputId}-error` : undefined}
            className="min-w-0 flex-1 rounded-md border border-fill-secondary bg-fill-quaternary px-2.5 py-1.5 focus-visible:border-accent focus-visible:outline-none"
          />
          <button
            type="submit"
            className="shrink-0 rounded-md bg-fill px-3 py-1.5 font-medium hover:bg-fill-secondary"
          >
            {t("processing.article_records.search")}
          </button>
        </div>
        {searchError && (
          <p id={`${inputId}-error`} role="alert" className="text-red">
            {t(`processing.article_records.${searchError}`)}
          </p>
        )}
      </form>

      {matches.length > 1 && (
        <section aria-labelledby={`${inputId}-matches`} className="space-y-2">
          <h3 id={`${inputId}-matches`} className="font-medium">
            {t("processing.article_records.choose_entry")}
          </h3>
          <ul className="max-h-48 space-y-1 overflow-auto overscroll-contain">
            {matches.map((entry) => (
              <li key={JSON.stringify([entry.sourceKey, entry.id])}>
                <button
                  type="button"
                  aria-pressed={!!selected && sameEntry(entry, selected)}
                  className="block w-full rounded-md border border-fill-secondary px-2.5 py-1.5 text-left hover:bg-fill-quaternary aria-pressed:bg-fill"
                  onClick={() =>
                    setLookup({ query: { id: entry.id, sourceKey: entry.sourceKey }, matches })
                  }
                >
                  <ArticleRecordIdentity entry={entry} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!response && (
        <p role="status" className="text-text-secondary">
          {t("processing.article_records.loading")}
        </p>
      )}
      {response && !data && (
        <p role="alert" className="text-red">
          {t("processing.article_records.request_failed")}
        </p>
      )}
      {data?.journalUnavailable && (
        <p role="status" className="text-text-secondary">
          {t("processing.article_records.journal_unavailable")}
        </p>
      )}
      {data && data.entries.length === 0 && (
        <p role="status" className="text-text-secondary">
          {t("processing.article_records.no_entry")}
        </p>
      )}
      {selected && (
        <section aria-labelledby={`${inputId}-selected`} className="space-y-2">
          <h3 id={`${inputId}-selected`} className="sr-only">
            {t("processing.article_records.timeline")}
          </h3>
          <div className="rounded-md border border-fill-secondary px-2.5 py-1.5">
            <ArticleRecordIdentity entry={selected} />
          </div>
          {data.records.length === 0 ? (
            <p role="status" className="text-text-secondary">
              {t("processing.article_records.no_records")}
            </p>
          ) : (
            <ol className="space-y-2">
              {data.records.map((record) => (
                <li key={JSON.stringify([selected.sourceKey, selected.id, record.recordId])}>
                  <ArticleRecordCard record={record} dateFormat={dateFormat} />
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  )
}

function ArticleRecordIdentity({ entry }: { entry: ArticleRecordEntry }) {
  const { t } = useTranslation("app")
  return (
    <>
      <span className="block break-words font-medium">
        {entry.title || t("processing.article_records.untitled")}
      </span>
      <span className="block break-all text-xs text-text-secondary">
        {t("processing.article_records.entry_source", {
          source: entry.sourceTitle ? `${entry.sourceTitle} (${entry.sourceKey})` : entry.sourceKey,
          id: entry.id,
        })}
      </span>
    </>
  )
}

function ArticleRecordCard({
  record,
  dateFormat,
}: {
  record: ArticleRecord
  dateFormat: Intl.DateTimeFormat
}) {
  const { t } = useTranslation("app")
  const [expanded, setExpanded] = useState(false)
  const timestamp = record.timestamp === null ? null : new Date(record.timestamp)
  const details = [
    [t("processing.article_records.rule"), record.rule],
    [t("processing.article_records.version"), record.version],
    [t("processing.article_records.model"), record.model],
    [t("processing.article_records.batch_id"), record.batchId],
    [t("processing.article_records.call_id"), record.callId],
    [
      t("processing.article_records.duration"),
      record.durationMs === undefined
        ? undefined
        : t("processing.article_records.duration_ms", { value: record.durationMs }),
    ],
    [t("processing.article_records.fingerprint"), record.materialFingerprint],
    [t("processing.article_records.input"), record.inputSummary],
  ].filter(([, value]) => value !== undefined)
  // 本地事件恢复、精确去重和卡片成员更新都无需模型回复。
  const responseNotice =
    record.rawResponseState === "missing" &&
    (record.execution === "local" || record.stage === "roundup" || record.stage === "exact_dedupe")
      ? "local"
      : record.rawResponseState === "truncated" && !record.rawResponse
        ? "oversize"
        : record.rawResponseState
  const canDisplayResponse =
    record.rawResponseState === "stored" ||
    record.rawResponseState === "truncated" ||
    record.rawResponseState === "redacted"

  return (
    <div className="space-y-2 rounded-md border border-fill-secondary px-2.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h4 className="font-medium">{t(`processing.article_records.stage.${record.stage}`)}</h4>
        <span
          className={
            record.status === "failed" ? "text-xs text-red" : "text-xs text-text-secondary"
          }
        >
          {t(`processing.article_records.status.${record.status}`)}
        </span>
        {record.origin === "historical" && (
          <span className="text-xs text-text-secondary">
            {t("processing.article_records.historical")}
          </span>
        )}
        {timestamp === null ? (
          <span className="ml-auto text-xs text-text-secondary">
            {t("processing.article_records.time_unknown")}
          </span>
        ) : (
          <time dateTime={timestamp.toISOString()} className="ml-auto text-xs text-text-secondary">
            {dateFormat.format(timestamp)}
          </time>
        )}
      </div>
      {(record.action || record.reason) && (
        <dl className="space-y-1 break-words">
          {record.action && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-text-secondary">{t("processing.article_records.action")}</dt>
              <dd className="min-w-0 whitespace-pre-wrap">{record.action}</dd>
            </div>
          )}
          {record.reason && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-text-secondary">{t("processing.article_records.reason")}</dt>
              <dd
                className={
                  expanded
                    ? "min-w-0 whitespace-pre-wrap"
                    : "line-clamp-2 min-w-0 whitespace-pre-wrap"
                }
              >
                {record.reason}
              </dd>
            </div>
          )}
        </dl>
      )}
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer text-text-secondary">
          {t("processing.article_records.details")}
        </summary>
        {expanded && (
          <div className="mt-2 space-y-3">
            {details.length > 0 && (
              <dl className="space-y-2">
                {details.map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs text-text-secondary">{label}</dt>
                    <dd className="whitespace-pre-wrap break-words">{value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {record.parsed !== undefined && (
              <ArticleRecordPayload
                label={t("processing.article_records.parsed")}
                value={record.parsed}
              />
            )}
            {record.usage !== undefined && (
              <ArticleRecordPayload
                label={t("processing.article_records.usage")}
                value={record.usage}
              />
            )}
            <div className="space-y-1">
              <h5 className="font-medium">{t("processing.article_records.raw_response")}</h5>
              {responseNotice !== "stored" && (
                <p className="text-text-secondary">
                  {t(`processing.article_records.response.${responseNotice}`)}
                </p>
              )}
              {canDisplayResponse && record.rawResponse !== undefined && (
                <pre className="max-h-48 overflow-auto overscroll-contain whitespace-pre-wrap break-all rounded-md bg-fill-quaternary p-2 text-xs">
                  {record.rawResponse}
                </pre>
              )}
            </div>
          </div>
        )}
      </details>
    </div>
  )
}

function ArticleRecordPayload({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="space-y-1">
      <h5 className="font-medium">{label}</h5>
      <pre className="max-h-48 overflow-auto overscroll-contain whitespace-pre-wrap break-all rounded-md bg-fill-quaternary p-2 text-xs">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  )
}

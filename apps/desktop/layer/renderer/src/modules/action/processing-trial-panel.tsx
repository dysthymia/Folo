import type { RuleSet } from "@follow/information-core"
import { ruleUsesAI } from "@follow/information-core"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { getOneTimeToken } from "../ai-chat/local-provider"
import type { ProcessingTrialResult } from "./processing-client"
import { createProcessingClient, ProcessingRequestError } from "./processing-client"
import { processingButtonClass } from "./processing-condition-editor"

const client = createProcessingClient(getOneTimeToken)

export function ProcessingTrialPanel({
  config,
  sourceKey,
  entryId,
  valid,
}: {
  config: RuleSet
  sourceKey?: string
  entryId?: string
  valid: boolean
}) {
  const { t } = useTranslation("app")
  const [result, setResult] = useState<ProcessingTrialResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<"request" | "target_read" | "read_state_unknown" | null>(
    null,
  )
  const controllerRef = useRef<AbortController | null>(null)
  useEffect(() => {
    // 样本或草稿变化即取消旧试运行，避免把不同条件的结果当作当前预览。
    controllerRef.current?.abort()
    setResult(null)
    setFailure(null)
    setBusy(false)
    return () => controllerRef.current?.abort()
  }, [config, sourceKey, entryId])
  // 汇总由独立内容流程形成，不将其试运行发送到旧文章生成接口。
  const roundupOnly =
    config.rules.some((rule) => rule.actions.some((action) => action.type === "group_entries")) &&
    !config.rules.some(
      (rule) =>
        ruleUsesAI(rule) ||
        rule.actions.some(
          (action) => action.type === "local_filter" && action.reviewMedia === "x_post",
        ),
    )
  const run = async () => {
    if (!sourceKey || !entryId || !valid) return
    const controller = new AbortController()
    controllerRef.current = controller
    setBusy(true)
    setFailure(null)
    setResult(null)
    try {
      const output = await client.trial(config, sourceKey, entryId, controller.signal)
      if (!controller.signal.aborted) setResult(output)
    } catch (cause) {
      // 已读或未知读态是处理资格问题，明确说明原因，避免用户反复重试模型。
      if (!controller.signal.aborted)
        setFailure(cause instanceof ProcessingRequestError ? (cause.code ?? "request") : "request")
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  if (roundupOnly)
    return <p className="text-sm text-text-secondary">{t("processing.roundup.rule_hint")}</p>
  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">{t("processing.trial_hint")}</p>
      <button
        type="button"
        className={processingButtonClass}
        disabled={!sourceKey || !entryId || !valid || busy}
        onClick={() => void run()}
      >
        {t(busy ? "processing.trial_running" : "processing.trial_run")}
      </button>
      {failure && (
        <p role="alert" className="text-sm text-red">
          {t(
            failure === "target_read"
              ? "processing.trial_read"
              : failure === "read_state_unknown"
                ? "processing.trial_read_unknown"
                : "processing.trial_failed",
          )}
        </p>
      )}
      {result && (
        <section
          aria-label={t("processing.trial_comparison")}
          className="space-y-4 text-sm"
          aria-live="polite"
        >
          <p>
            {t("processing.trial_model", {
              model: result.model,
              input: result.usage?.inputTokens ?? "—",
              output: result.usage?.outputTokens ?? "—",
            })}
          </p>
          <div className="grid gap-4 lg:grid-cols-2">
            {(["before", "after"] as const).map((key) => {
              const item = result[key]
              return (
                <article
                  key={key}
                  className="space-y-2 rounded-lg border border-fill-secondary p-3"
                >
                  <h4 className="font-medium">
                    {t(key === "before" ? "processing.trial_before" : "processing.trial_after")}
                  </h4>
                  {item ? (
                    <>
                      <p className="font-medium">{item.title}</p>
                      <p className="whitespace-pre-wrap">{item.summary}</p>
                      <p>
                        {t(`processing.trial_status.${item.status}`)} · {item.reason}
                      </p>
                      {item.xDimMatches?.map((match) => (
                        <p className="text-text-secondary" key={match.ruleId}>
                          {t("automation.action.dim")} · {match.reason}
                        </p>
                      ))}
                      <details>
                        <summary>
                          {t("processing.trial_citations", { count: item.facts.length })}
                        </summary>
                        <ol className="space-y-3 p-3">
                          {item.facts.map((fact, index) => (
                            <li key={index}>
                              <p>{fact.text}</p>
                              <blockquote className="border-l-2 border-fill-secondary pl-3 text-text-secondary">
                                {fact.quote}
                              </blockquote>
                            </li>
                          ))}
                        </ol>
                      </details>
                    </>
                  ) : (
                    <p>{t("processing.trial_no_before")}</p>
                  )}
                </article>
              )
            })}
          </div>
          {result.aggregation.map((group) => (
            <div key={group.ruleId}>
              <h4 className="font-medium">
                {t("processing.trial_candidates", {
                  name: config.rules.find((rule) => rule.id === group.ruleId)?.name ?? group.ruleId,
                  count: group.count,
                })}
              </h4>
              <p className="text-text-secondary">{t("processing.trial_candidates_hint")}</p>
              <ul className="list-inside list-disc">
                {group.candidates.map((item) => (
                  <li key={item.inputSeq}>{item.title}</li>
                ))}
              </ul>
              {group.count > group.candidates.length && (
                <p>
                  {t("processing.trial_candidates_more", {
                    count: group.count - group.candidates.length,
                  })}
                </p>
              )}
            </div>
          ))}
          <details>
            <summary>{t("processing.trial_original")}</summary>
            <h4 className="font-medium">{result.original.title}</h4>
            <p className="whitespace-pre-wrap">{result.original.text}</p>
          </details>
        </section>
      )}
    </div>
  )
}

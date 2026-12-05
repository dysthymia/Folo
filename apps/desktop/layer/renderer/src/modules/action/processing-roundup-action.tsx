import type { AutomationRule } from "@follow/information-core"
import { useTranslation } from "react-i18next"

import type { ProcessingEditor } from "./processing-client"
import { ProcessingConditionEditor } from "./processing-condition-editor"

type RoundupAction = Extract<AutomationRule["actions"][number], { type: "group_entries" }>

// 两处规则编辑入口共用候选范围；汇总不暴露综述的生成指令或展示策略。
export function ProcessingRoundupAction({
  action,
  onChange,
  sources,
  tags,
  listMemberships,
  sourceInventoryKnown,
}: {
  action: RoundupAction
  onChange: (action: RoundupAction) => void
  sources: ProcessingEditor["sources"]
  tags: ProcessingEditor["subscriptionTags"]["tags"]
  listMemberships: ProcessingEditor["listMemberships"]
  sourceInventoryKnown: boolean
}) {
  const { t } = useTranslation("app")
  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">{t("processing.roundup.rule_hint")}</p>
      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t("processing.roundup.scope")}</legend>
        <p className="text-text-secondary">{t("processing.roundup.scope_hint")}</p>
        <ProcessingConditionEditor
          value={action.scope}
          sources={sources}
          tags={tags}
          listMemberships={listMemberships}
          sourceInventoryKnown={sourceInventoryKnown}
          onChange={(scope) => onChange({ ...action, scope })}
        />
      </fieldset>
    </div>
  )
}

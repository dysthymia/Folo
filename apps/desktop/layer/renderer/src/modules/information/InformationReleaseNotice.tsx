import { useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"

import { getInformationReleaseMismatch, subscribeInformationReleaseMismatch } from "./request-init"

const serverSnapshot = () => false
const reloadPage = () => window.location.reload()
// 原生文章列表常驻一处刷新提示，不强制重载或打断用户正在阅读、编辑的内容。
export function InformationReleaseNotice({ onReload = reloadPage }: { onReload?: () => void }) {
  const outdated = useSyncExternalStore(
    subscribeInformationReleaseMismatch,
    getInformationReleaseMismatch,
    serverSnapshot,
  )
  const { t } = useTranslation("app")
  if (!outdated) return null
  return (
    <div
      role="alert"
      className="flex shrink-0 flex-wrap items-center gap-2 bg-fill-secondary px-5 py-2 text-xs text-text"
      onClick={(event) => event.stopPropagation()}
    >
      <span>{t("information.release_updated")}</span>
      <button
        type="button"
        className="min-h-6 rounded px-2 text-blue underline underline-offset-2"
        onClick={onReload}
      >
        {t("information.reload_page")}
      </button>
    </div>
  )
}

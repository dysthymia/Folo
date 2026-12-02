// @vitest-environment jsdom
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"

import { InformationReleaseNotice } from "./InformationReleaseNotice"
import { verifyInformationRelease } from "./request-init"

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

// 验证常驻提示能接住请求事件，晚挂载仍可恢复；刷新必须由用户激活按钮。
it("版本错误显示一处可操作刷新提示，保留焦点且不自动重载", async () => {
  vi.stubEnv("VITE_FOLO_LOCAL_RELEASE_ID", "page-version")
  const host = document.createElement("div")
  document.body.append(host)
  const focus = document.createElement("button")
  document.body.append(focus)
  focus.focus()
  const reload = vi.fn()
  let root = createRoot(host)
  try {
    await act(async () => root.render(<InformationReleaseNotice onReload={reload} />))
    expect(host.textContent).toBe("")
    await act(async () => {
      expect(() =>
        verifyInformationRelease(
          new Response(null, { headers: { "X-Folo-Local-Release": "server-version" } }),
        ),
      ).toThrow()
    })
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(document.activeElement).toBe(focus)
    expect(reload).not.toHaveBeenCalled()
    await act(async () => host.querySelector("button")!.click())
    expect(reload).toHaveBeenCalledTimes(1)
    await act(async () => root.unmount())
    root = createRoot(host)
    await act(async () => root.render(<InformationReleaseNotice onReload={reload} />))
    expect(host.textContent).toContain("information.reload_page")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    focus.remove()
    vi.unstubAllEnvs()
  }
})

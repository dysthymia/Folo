import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { useProcessingEntryOverride } from "./processing-entry-override"

const mocks = vi.hoisted(() => ({
  owner: "owner",
  load: vi.fn(),
  write: vi.fn(),
  refresh: vi.fn(),
  apply: vi.fn(),
}))
vi.mock("@follow/store/user/hooks", () => ({ useWhoami: () => ({ id: mocks.owner }) }))
vi.mock("~/modules/information/processing-reader-client", () => ({
  loadEntryOverrides: mocks.load,
  readingRequest: mocks.write,
  mutationSchemas: { override: {} },
}))
vi.mock("~/modules/information/processing-role-client", () => ({
  refreshServiceProcessingRoles: mocks.refresh,
  applyContentDedupeRoles: mocks.apply,
  processingEntryRolesResponseSchema: {},
}))

const cleanups: Array<() => Promise<void>> = []
beforeAll(() => {
  ;(globalThis as typeof globalThis & { React: typeof React }).React = React
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.resetAllMocks()
  mocks.owner = "owner"
})

const show = async () => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  let result!: ReturnType<typeof useProcessingEntryOverride>
  const Probe = () => {
    result = useProcessingEntryOverride()
    return null
  }
  const render = async () => {
    await act(async () => root.render(<Probe />))
  }
  await render()
  cleanups.push(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  return { current: () => result, render }
}

describe("组成员的人工恢复", () => {
  it("内容标签恢复携带指纹并立即应用响应，不查询旧覆盖", async () => {
    mocks.write.mockResolvedValueOnce({ roles: [] })
    mocks.apply.mockReturnValueOnce(true)
    const probe = await show()
    await act(async () => {
      expect(await probe.current().restoreContent(2, "f".repeat(64))).toBe(true)
    })
    expect(mocks.write).toHaveBeenCalledWith(
      "processing/content-dedupe/entries/2/restore",
      {},
      expect.any(AbortSignal),
      { expectedFingerprint: "f".repeat(64) },
    )
    expect(mocks.apply).toHaveBeenCalledWith([], "owner", expect.any(AbortSignal))
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
  it("内容标签恢复失败保留现有角色并显示错误", async () => {
    mocks.write.mockRejectedValueOnce(new Error("conflict"))
    const probe = await show()
    await act(async () => {
      expect(await probe.current().restoreContent(2, "f".repeat(64))).toBe(false)
    })
    expect(probe.current().failed).toBe(true)
    expect(mocks.apply).not.toHaveBeenCalled()
  })
  it("内容标签恢复跨账号返回不能写入角色", async () => {
    let resolve!: (value: { roles: [] }) => void
    mocks.write.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const probe = await show()
    let pending!: Promise<boolean>
    await act(async () => {
      pending = probe.current().restoreContent(2, "f".repeat(64))
    })
    mocks.owner = "other"
    await probe.render()
    await act(async () => {
      resolve({ roles: [] })
      expect(await pending).toBe(false)
    })
    expect(mocks.apply).not.toHaveBeenCalled()
  })
  it("已知版本直接提交单成员覆盖，不查询全库，随后刷新角色", async () => {
    const probe = await show()
    await act(async () => {
      expect(await probe.current().setMode(2, "restore", 7)).toBe(true)
    })
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.write).toHaveBeenCalledWith(
      "processing/entries/2/override",
      {},
      expect.any(AbortSignal),
      { mode: "restore", expectedRevision: 7 },
    )
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it("账号切换后取消在途恢复，晚返回结果不能刷新新账号角色", async () => {
    let resolve!: () => void
    mocks.write.mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done
      }),
    )
    const probe = await show()
    let pending!: Promise<boolean>
    await act(async () => {
      pending = probe.current().setMode(2, "restore", 7)
    })
    const signal = mocks.write.mock.calls[0]![2] as AbortSignal
    mocks.owner = "other"
    await probe.render()
    expect(signal.aborted).toBe(true)
    await act(async () => {
      resolve()
      expect(await pending).toBe(false)
    })
    expect(mocks.refresh).not.toHaveBeenCalled()
  })
})

import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeAll, expect, test, vi } from "vitest"

import { useManualTimelineRefresh } from "./refresh-reset"

const host = document.createElement("div")
const root = createRoot(host)
let result: ReturnType<typeof useManualTimelineRefresh>
const pending: Array<() => void> = []
const refresh = vi.fn(() => new Promise<void>((resolve) => pending.push(resolve)))
function Probe({ identity }: { identity: string }) {
  result = useManualTimelineRefresh(refresh, identity)
  return null
}

beforeAll(() => {
  ;(globalThis as typeof globalThis & { React: typeof React }).React = React
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(async () => {
  await act(() => root.render(null))
  pending.length = 0
  refresh.mockClear()
})

test("后台重新渲染不转动刷新按钮，显式刷新直到响应完成才结束", async () => {
  await act(() => root.render(<Probe identity="all" />))
  expect(result.isRefreshing).toBe(false)
  await act(() => root.render(<Probe identity="all" />))
  expect(result.isRefreshing).toBe(false)
  let request: Promise<void>
  await act(() => {
    request = result.refetch()
  })
  expect(result.isRefreshing).toBe(true)
  await act(async () => {
    pending.shift()?.()
    await request
  })
  expect(result.isRefreshing).toBe(false)
})

test("切换范围及旧请求结束不干扰当前范围的刷新状态", async () => {
  await act(() => root.render(<Probe identity="first" />))
  let first: Promise<void>
  await act(() => {
    first = result.refetch()
  })
  await act(() => root.render(<Probe identity="second" />))
  expect(result.isRefreshing).toBe(false)
  let second: Promise<void>
  await act(() => {
    second = result.refetch()
  })
  expect(result.isRefreshing).toBe(true)
  await act(async () => {
    pending.shift()?.()
    await first
  })
  expect(result.isRefreshing).toBe(true)
  await act(async () => {
    pending.shift()?.()
    await second
  })
  expect(result.isRefreshing).toBe(false)
})

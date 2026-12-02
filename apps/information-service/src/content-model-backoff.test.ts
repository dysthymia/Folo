import { expect, it, vi } from "vitest"

import type { CodexJsonOptions } from "./codex"
import { CodexRunError } from "./codex"
import { ContentModelBackoff, ContentModelDeferred } from "./content-model-backoff"

const request: CodexJsonOptions<null> = {
  model: "test",
  runtimeDir: "/tmp/unused-folo-backoff",
  prompt: "fixture",
  schema: {},
  validate: (value): value is null => value === null,
}

it("同一波故障触发一次退避，探测成功后才允许恢复并发", async () => {
  let now = 0
  let attempt = 0
  const report = vi.fn()
  const gate = new ContentModelBackoff(
    report,
    async <T>() => {
      // 前两个真实请求属于同一波；退避期间的调用不会经过这里。
      if ([2, 3].includes(++attempt)) throw new CodexRunError("CONNECTION")
      return {
        result: null as T,
        model: "test",
        durationMs: 0,
        queueDurationMs: 0,
        toolCalls: 0,
        usage: null,
      }
    },
    () => now,
  )
  const initial = gate.execute(request)
  await expect(gate.execute(request)).rejects.toBeInstanceOf(ContentModelDeferred)
  await initial
  await Promise.allSettled([gate.execute(request), gate.execute(request)])
  expect(report.mock.calls).toEqual([
    ["ready", 0],
    ["CONNECTION", 60_000],
  ])
  await expect(gate.execute(request)).rejects.toBeInstanceOf(ContentModelDeferred)
  now = 60_000
  const probe = gate.execute(request)
  await expect(gate.execute(request)).rejects.toBeInstanceOf(ContentModelDeferred)
  await probe
  expect(attempt).toBe(4)
  expect(report.mock.calls).toEqual([
    ["ready", 0],
    ["CONNECTION", 60_000],
    ["recovered", 0],
  ])
  expect(gate.canStart()).toBe(true)
})

it("限额错误延长退避，停止期内不给供应商发请求", async () => {
  let now = 0
  const report = vi.fn()
  const gate = new ContentModelBackoff(
    report,
    async () => {
      throw new CodexRunError("RATE_LIMIT")
    },
    () => now,
  )
  await expect(gate.execute(request)).rejects.toMatchObject({ code: "RATE_LIMIT" })
  now = 299_999
  await expect(gate.execute(request)).rejects.toBeInstanceOf(ContentModelDeferred)
  now = 300_000
  await expect(gate.execute(request)).rejects.toMatchObject({ code: "RATE_LIMIT" })
  expect(report.mock.calls).toEqual([
    ["RATE_LIMIT", 300_000],
    ["RATE_LIMIT", 600_000],
  ])
})

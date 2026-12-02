import { describe, expect, it } from "vitest"

import { CodexExecutionQueueError, runSerialized } from "./codex-execution-queue"

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe("Codex runtime 执行队列", () => {
  it("相同 runtime 的并发高水位为 1", async () => {
    const first = deferred<void>()
    const second = deferred<void>()
    let active = 0
    let highWater = 0
    const execute = (gate: ReturnType<typeof deferred<void>>) => async () => {
      active += 1
      highWater = Math.max(highWater, active)
      await gate.promise
      active -= 1
    }

    const one = runSerialized("/tmp/folo-runtime", undefined, execute(first))
    const two = runSerialized("/tmp/folo-runtime/../folo-runtime", undefined, execute(second))
    await Promise.resolve()
    expect(highWater).toBe(1)
    first.resolve()
    await Promise.resolve()
    expect(highWater).toBe(1)
    second.resolve()
    await Promise.all([one, two])
  })

  it("等待任务取消后不会执行，也不会阻塞后续任务", async () => {
    const first = deferred<void>()
    let canceledExecuted = false
    let subsequentExecuted = false
    const controller = new AbortController()
    const one = runSerialized("/tmp/folo-cancel", undefined, () => first.promise)
    const canceled = runSerialized("/tmp/folo-cancel", controller.signal, async () => {
      canceledExecuted = true
    })
    const subsequent = runSerialized("/tmp/folo-cancel", undefined, async () => {
      subsequentExecuted = true
    })

    await Promise.resolve()
    controller.abort()
    await expect(canceled).rejects.toEqual(expect.objectContaining({ code: "aborted" }))
    first.resolve()
    await Promise.all([one, subsequent])
    expect(canceledExecuted).toBe(false)
    expect(subsequentExecuted).toBe(true)
  })

  it("执行异常仍会释放同一 runtime 的槽位", async () => {
    let secondExecuted = false
    const failed = runSerialized("/tmp/folo-error", undefined, async () => {
      throw new Error("runner_failed")
    })
    const next = runSerialized("/tmp/folo-error", undefined, async () => {
      secondExecuted = true
      return "ok"
    })

    await expect(failed).rejects.toThrow("runner_failed")
    await expect(next).resolves.toBe("ok")
    expect(secondExecuted).toBe(true)
  })

  it("不同 runtime 可以并行执行", async () => {
    const first = deferred<void>()
    const second = deferred<void>()
    let started = 0
    const one = runSerialized("/tmp/folo-runtime-a", undefined, async () => {
      started += 1
      await first.promise
    })
    const two = runSerialized("/tmp/folo-runtime-b", undefined, async () => {
      started += 1
      await second.promise
    })

    await Promise.resolve()
    expect(started).toBe(2)
    first.resolve()
    second.resolve()
    await Promise.all([one, two])
  })

  it("已取消的任务从不调用 execute", async () => {
    const controller = new AbortController()
    controller.abort()
    let executed = false
    await expect(
      runSerialized("/tmp/folo-already-aborted", controller.signal, async () => {
        executed = true
      }),
    ).rejects.toBeInstanceOf(CodexExecutionQueueError)
    expect(executed).toBe(false)
  })
})

describe("显式后台并发槽位", () => {
  it("五个任务真正并发，第六个等待，且队首独占任务不会被绕过", async () => {
    const gates = Array.from({ length: 5 }, () => deferred<void>())
    const started: string[] = []
    const tasks = gates.map((gate, index) =>
      runSerialized(
        "/tmp/folo-shared-five",
        undefined,
        async () => {
          started.push(String(index))
          await gate.promise
        },
        5,
      ),
    )
    const exclusiveGate = deferred<void>()
    const exclusive = runSerialized("/tmp/folo-shared-five", undefined, async () => {
      started.push("exclusive")
      await exclusiveGate.promise
    })
    const sixth = runSerialized(
      "/tmp/folo-shared-five",
      undefined,
      async () => {
        started.push("sixth")
      },
      5,
    )
    await Promise.resolve()
    expect(started).toEqual(["0", "1", "2", "3", "4"])
    gates[0]!.resolve()
    await tasks[0]
    await Promise.resolve()
    expect(started).toHaveLength(5)
    for (const gate of gates.slice(1)) gate.resolve()
    await Promise.all(tasks)
    await Promise.resolve()
    expect(started).toHaveLength(6)
    expect(started.at(-1)).toBe("exclusive")
    exclusiveGate.resolve()
    await Promise.all([exclusive, sixth])
    expect(started.at(-1)).toBe("sixth")
  })

  it("取消排队中的独占任务会立即放行后续共享任务，同步异常释放槽位", async () => {
    const gate = deferred<void>()
    const controller = new AbortController()
    const first = runSerialized("/tmp/folo-shared-abort", undefined, () => gate.promise, 5)
    const canceled = runSerialized(
      "/tmp/folo-shared-abort",
      controller.signal,
      async () => undefined,
    )
    const failed = runSerialized(
      "/tmp/folo-shared-abort",
      undefined,
      () => {
        throw new Error("sync_failure")
      },
      5,
    )
    const next = runSerialized("/tmp/folo-shared-abort", undefined, async () => "ok", 5)
    controller.abort()
    await expect(canceled).rejects.toBeInstanceOf(CodexExecutionQueueError)
    await expect(failed).rejects.toThrow("sync_failure")
    await expect(next).resolves.toBe("ok")
    gate.resolve()
    await first
  })

  it("运行中取消由执行器结束后释放槽位，上限强制不超过五", async () => {
    const controller = new AbortController()
    const gates = Array.from({ length: 5 }, () => deferred<void>())
    const tasks = gates.map((gate, index) =>
      runSerialized(
        "/tmp/folo-shared-active-abort",
        index === 0 ? controller.signal : undefined,
        () =>
          index === 0
            ? new Promise<void>((resolve) => {
                controller.signal.addEventListener("abort", () => resolve(), { once: true })
              })
            : gate.promise,
        100,
      ),
    )
    let sixthStarted = false
    const sixth = runSerialized(
      "/tmp/folo-shared-active-abort",
      undefined,
      async () => {
        sixthStarted = true
      },
      100,
    )
    await Promise.resolve()
    expect(sixthStarted).toBe(false)
    controller.abort()
    await tasks[0]
    await sixth
    expect(sixthStarted).toBe(true)
    for (const gate of gates) gate.resolve()
    await Promise.all(tasks)
  })
})

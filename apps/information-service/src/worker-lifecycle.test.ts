import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { describe, expect, it, vi } from "vitest"

import {
  runWorkerLoop,
  serviceRoles,
  tryLockRoleProjection,
  workerReleaseChanged,
} from "./worker-lifecycle"

describe("independent web and worker lifecycle", () => {
  it("慢综述不阻塞标签通道，发布切换会等待所有在途通道提交", async () => {
    let changed = false
    let finishStory!: () => void
    let labels = 0
    const story = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finishStory = resolve
      })
    })
    const loop = runWorkerLoop({
      signal: new AbortController().signal,
      recover: () => {},
      runJob: async () => {},
      runProcessing: async () => {},
      shouldReload: () => changed,
      idleMs: 0,
      lanes: [
        async () => {
          labels++
          if (labels === 3) changed = true
        },
        story,
      ],
    })
    await vi.waitFor(() => expect(labels).toBe(3))
    expect(story).toHaveBeenCalledOnce()
    let stopped = false
    void loop.then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    finishStory()
    await loop
    expect(stopped).toBe(true)
  })

  it("单通道失败不会遗留领取循环，也不会取消其他已开始调用", async () => {
    let finish!: () => void
    const running = vi.fn(async (signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      expect(signal.aborted).toBe(false)
    })
    const failure = new Error("lane failed")
    const onLaneError = vi.fn()
    const loop = runWorkerLoop({
      signal: new AbortController().signal,
      recover: () => {},
      runJob: async () => {},
      runProcessing: async () => {},
      shouldReload: () => false,
      idleMs: 0,
      onLaneError,
      lanes: [
        running,
        async function failingLane() {
          throw failure
        },
      ],
    })
    const rejection = expect(loop).rejects.toBe(failure)
    await vi.waitFor(() => expect(running).toHaveBeenCalledOnce())
    expect(onLaneError).toHaveBeenCalledExactlyOnceWith("failingLane", failure)
    finish()
    await rejection
  })

  it("单次命令按标签、去重、综述的依赖顺序各执行一次", async () => {
    const order: string[] = []
    await runWorkerLoop({
      signal: new AbortController().signal,
      recover: () => {},
      runJob: async () => {
        order.push("job")
      },
      runProcessing: async () => {
        order.push("legacy")
      },
      shouldReload: () => false,
      once: true,
      lanes: ["tags", "dedupe", "stories"].map((name) => async () => {
        order.push(name)
      }),
    })
    expect(order).toEqual(["job", "legacy", "tags", "dedupe", "stories"])
  })
  it("keeps queue recovery and execution out of the web role", () => {
    expect(serviceRoles("serve-web")).toEqual({ web: true, worker: false, once: false })
    expect(serviceRoles("worker")).toEqual({ web: false, worker: true, once: false })
    expect(serviceRoles("serve")).toEqual({ web: true, worker: true, once: false })
  })

  it("finishes an active rule batch without aborting its signal before reloading", async () => {
    const controller = new AbortController()
    let changed = false
    let finish!: () => void
    const recover = vi.fn()
    const runJob = vi.fn(async () => {})
    const runProcessing = vi.fn(async (signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      expect(signal.aborted).toBe(false)
    })
    const loop = runWorkerLoop({
      signal: controller.signal,
      recover,
      runJob,
      runProcessing,
      shouldReload: () => changed,
      idleMs: 0,
    })
    await vi.waitFor(() => expect(runProcessing).toHaveBeenCalledTimes(1))
    changed = true
    // 发布指针已变化时调用仍继续，只有批次提交完成才允许退出。
    expect(controller.signal.aborted).toBe(false)
    finish()
    await loop
    expect(recover).toHaveBeenCalledOnce()
    expect(runJob).toHaveBeenCalledOnce()
    expect(runProcessing).toHaveBeenCalledOnce()
  })

  it("does not claim a rule batch after a scan finishes on an old release", async () => {
    let changed = false
    const runProcessing = vi.fn(async () => {})
    await runWorkerLoop({
      signal: new AbortController().signal,
      recover: () => {},
      runJob: async () => {
        changed = true
      },
      runProcessing,
      shouldReload: () => changed,
    })
    expect(runProcessing).not.toHaveBeenCalled()
  })

  it("角色重建互斥使用独立文件，先占者结束后其他连接可以领取", async () => {
    const directory = await mkdtemp(join(tmpdir(), "folo-role-lock-"))
    try {
      const lock = join(directory, "roles.sqlite")
      const release = tryLockRoleProjection(lock)
      expect(release).toBeTypeOf("function")
      try {
        expect(tryLockRoleProjection(lock)).toBeUndefined()
      } finally {
        release?.()
      }
      const next = tryLockRoleProjection(lock)
      expect(next).toBeTypeOf("function")
      next?.()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("detects an atomic runtime switch while retaining the old release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "folo-worker-release-"))
    try {
      const old = join(directory, "old")
      const next = join(directory, "next")
      const pointer = join(directory, "current")
      await mkdir(old)
      await mkdir(next)
      const manifest = (hash: string) => JSON.stringify({ files: { "index.mjs": hash } })
      await writeFile(join(old, "local-release.json"), manifest("same-backend"))
      await writeFile(join(next, "local-release.json"), manifest("same-backend"))
      await symlink(old, pointer)
      expect(workerReleaseChanged(pointer, old)).toBe(false)
      await rm(pointer)
      await symlink(next, pointer)
      // 即使后台文件相同，也必须完成三端同版本的切换。
      expect(workerReleaseChanged(pointer, old)).toBe(true)
      expect(workerReleaseChanged()).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

import { readFileSync, realpathSync } from "node:fs"
import { setTimeout } from "node:timers/promises"

import { join } from "pathe"

// 网页进程不获取执行锁或恢复队列，避免更新页面时误判另一个进程的任务已中断。
export function serviceRoles(command: string) {
  return {
    web: command === "serve" || command === "serve-web",
    worker: command === "serve" || command === "worker" || command === "run-once",
    once: command === "run-once",
  }
}

export function workerReleaseChanged(pointer?: string, runtime?: string) {
  if (!pointer || !runtime) return false
  // 读取原子切换的发布指针；旧目录会保留到当前执行器安全退出之后。
  const current = realpathSync(pointer)
  const running = realpathSync(runtime)
  if (current === running) return false
  // 只更新界面时后台代码摘要不变，执行器连安全重启都无需进行。
  const backend = (directory: string): string => {
    const manifest = JSON.parse(readFileSync(join(directory, "local-release.json"), "utf8")) as {
      files: Record<string, string>
    }
    const hash = manifest.files["index.mjs"]
    if (!hash) throw new Error("invalid_worker_release")
    return hash
  }
  return backend(current) !== backend(running)
}

export async function runWorkerLoop(options: {
  signal: AbortSignal
  recover: () => void
  runJob: (signal: AbortSignal) => Promise<void>
  runProcessing: (signal: AbortSignal) => Promise<void>
  // 新标签、去重和综述各自等待自己的批次，共享模型队列限制总并发。
  lanes?: Array<(signal: AbortSignal) => Promise<void>>
  shouldReload: () => boolean
  once?: boolean
  idleMs?: number
}) {
  options.recover()
  let failed = false
  const stopped = () => failed || options.signal.aborted || options.shouldReload()
  const legacy = async (signal: AbortSignal) => {
    await options.runJob(signal)
    if (!stopped()) await options.runProcessing(signal)
  }
  // 单次命令按依赖顺序各做一轮，便于离线核验标签发布后的下游结果。
  if (options.once) {
    for (const run of [legacy, ...(options.lanes ?? [])]) {
      if (stopped()) break
      await run(options.signal)
    }
    return
  }
  const loop = async (run: (signal: AbortSignal) => Promise<void>) => {
    try {
      while (!stopped()) {
        await run(options.signal)
        if (stopped()) break
        await setTimeout(options.idleMs ?? 1000, undefined, { signal: options.signal }).catch(
          () => {},
        )
      }
    } catch (error) {
      // 一条通道失败后停止领取新任务，其余已付费调用完成提交后再一起退出。
      failed = true
      throw error
    }
  }
  // 发布切换也等待所有在途批次完成，不让慢综述阻塞下一波标签。
  const results = await Promise.allSettled([legacy, ...(options.lanes ?? [])].map(loop))
  const error = results.find((result) => result.status === "rejected")
  if (error?.status === "rejected") throw error.reason
}

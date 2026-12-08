import { realpathSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { setTimeout } from "node:timers/promises"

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
  // 界面更新也切换发布目录。外层在现有批次提交后退出，随后从新指针启动。
  return realpathSync(pointer) !== realpathSync(runtime)
}

// 用独立的空数据库做跨进程互斥。重建期间不持有业务库写锁，进程退出自动解锁。
export function tryLockRoleProjection(path: string): (() => void) | undefined {
  const lock = new DatabaseSync(path, { timeout: 0 })
  try {
    lock.exec("BEGIN IMMEDIATE")
    return () => lock.close()
  } catch (error) {
    lock.close()
    const code = error instanceof Error && "errcode" in error ? error.errcode : undefined
    if (typeof code === "number" && (code & 255) === 5) return undefined
    throw error
  }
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
  onLaneError?: (lane: string, error: unknown) => void
  deferLaneError?: (lane: string, error: unknown) => boolean
}) {
  options.recover()
  let failed = false
  const stopped = () => failed || options.signal.aborted || options.shouldReload()
  const legacy = async function legacy(signal: AbortSignal) {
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
        try {
          await run(options.signal)
        } catch (error) {
          if (!options.deferLaneError?.(run.name, error)) throw error
        }
        if (stopped()) break
        await setTimeout(options.idleMs ?? 1000, undefined, { signal: options.signal }).catch(
          () => {},
        )
      }
    } catch (error) {
      // 一条通道失败后停止领取新任务，其余已付费调用完成提交后再一起退出。
      failed = true
      // 在其他通道完成在途任务之前记录真正失败时间和通道。
      options.onLaneError?.(run.name || "unnamed", error)
      throw error
    }
  }
  // 发布切换也等待所有在途批次完成，不让慢综述阻塞下一波标签。
  const results = await Promise.allSettled([legacy, ...(options.lanes ?? [])].map(loop))
  const error = results.find((result) => result.status === "rejected")
  if (error?.status === "rejected") throw error.reason
}

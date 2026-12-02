import { resolve } from "pathe"

type QueueTask<T> = {
  signal: AbortSignal | undefined
  concurrencyLimit: number
  execute: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
  removeAbortListener: () => void
}

type RuntimeQueue = {
  activeLimits: number[]
  tasks: Array<QueueTask<unknown>>
}

const queues = new Map<string, RuntimeQueue>()

// 同一 runtime 共用 FIFO 队列；默认任务独占，显式后台任务最多共享五个槽位。
export function runSerialized<T>(
  runtimeDir: string,
  signal: AbortSignal | undefined,
  execute: () => Promise<T>,
  concurrencyLimit = 1,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new CodexExecutionQueueError("aborted"))
  const limit = Number.isFinite(concurrencyLimit)
    ? Math.max(1, Math.min(5, Math.floor(concurrencyLimit)))
    : 1
  const key = resolve(runtimeDir)
  let queue = queues.get(key)
  if (!queue) {
    queue = { activeLimits: [], tasks: [] }
    queues.set(key, queue)
  }

  return new Promise<T>((resolveTask, rejectTask) => {
    const task: QueueTask<T> = {
      signal,
      concurrencyLimit: limit,
      execute,
      resolve: resolveTask,
      reject: rejectTask,
      removeAbortListener: () => undefined,
    }
    const abort = () => {
      const index = queue!.tasks.indexOf(task as QueueTask<unknown>)
      if (index < 0) return
      queue!.tasks.splice(index, 1)
      task.removeAbortListener()
      rejectTask(new CodexExecutionQueueError("aborted"))
      pump(key, queue!)
    }
    if (signal) {
      signal.addEventListener("abort", abort, { once: true })
      task.removeAbortListener = () => signal.removeEventListener("abort", abort)
    }
    queue.tasks.push(task as QueueTask<unknown>)
    pump(key, queue)
  })
}

function pump(key: string, queue: RuntimeQueue): void {
  while (queue.tasks.length) {
    const task = queue.tasks[0]!
    if (task.signal?.aborted) {
      queue.tasks.shift()
      task.removeAbortListener()
      task.reject(new CodexExecutionQueueError("aborted"))
      continue
    }
    // 不绕过队首独占任务；每个活动任务声明的上限都必须得到遵守。
    const capacity = Math.min(task.concurrencyLimit, ...queue.activeLimits)
    if (queue.activeLimits.length >= capacity) break
    queue.tasks.shift()
    queue.activeLimits.push(task.concurrencyLimit)
    task.removeAbortListener()
    // 用微任务调用 execute，保证同步抛错也能释放槽位；运行中取消由执行器收尾。
    Promise.resolve()
      .then(task.execute)
      .then(task.resolve, task.reject)
      .finally(() => {
        queue.activeLimits.splice(queue.activeLimits.indexOf(task.concurrencyLimit), 1)
        pump(key, queue)
      })
  }
  cleanup(key, queue)
}

function cleanup(key: string, queue: RuntimeQueue): void {
  if (!queue.activeLimits.length && !queue.tasks.length && queues.get(key) === queue)
    queues.delete(key)
}

export class CodexExecutionQueueError extends Error {
  constructor(public readonly code: "aborted") {
    super(code)
  }
}

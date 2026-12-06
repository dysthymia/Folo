import { parentPort, Worker, workerData } from "node:worker_threads"

const legacyWorker = "folo-legacy-processing"
type Step = "job" | "processing"
type Request = Step | "abort" | "close"

export const isLegacyWorker = () => workerData === legacyWorker

export function serveLegacyWorker(steps: Record<Step, (signal: AbortSignal) => Promise<void>>) {
  const port = parentPort
  if (!port) throw new Error("legacy_worker_port_missing")
  const controller = new AbortController()
  return new Promise<void>((resolve, reject) => {
    port.on("message", (request: Request) => {
      if (request === "abort") controller.abort()
      else if (request === "close") resolve()
      else {
        void steps[request](controller.signal).then(() => port.postMessage("done"), reject)
      }
    })
  }).finally(() => port.close())
}

export function startLegacyWorker(entry: URL) {
  // 分开事件循环和 SQLite 连接。模型请求仍使用同一 runtime 目录里的槽位。
  const worker = new Worker(entry, { workerData: legacyWorker })
  let failure: Error | undefined
  let pending: { resolve: () => void; reject: (error: Error) => void } | undefined
  const fail = (error: Error) => {
    failure = error
    const current = pending
    pending = undefined
    current?.reject(error)
  }
  worker.on("error", fail)
  worker.on("message", (message: unknown) => {
    if (message !== "done") return
    const current = pending
    pending = undefined
    current?.resolve()
  })
  const exited = new Promise<void>((resolve) => {
    worker.once("exit", () => {
      fail(new Error("legacy_worker_exited"))
      resolve()
    })
  })
  return {
    async run(step: Step, signal: AbortSignal) {
      if (signal.aborted) return
      if (failure) throw failure
      if (pending) throw new Error("legacy_worker_busy")
      const abort = () => worker.postMessage("abort" satisfies Request)
      signal.addEventListener("abort", abort, { once: true })
      try {
        await new Promise<void>((resolve, reject) => {
          pending = { resolve, reject }
          worker.postMessage(step)
        })
      } finally {
        signal.removeEventListener("abort", abort)
      }
    },
    async close() {
      // 主循环已等待在途任务结案，再关闭线程和连接。
      worker.postMessage("close" satisfies Request)
      await exited
    },
  }
}

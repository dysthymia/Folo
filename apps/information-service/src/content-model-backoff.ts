import type { CodexJsonOptions } from "./codex"
import { CodexRunError, runCodexJson } from "./codex"

export class ContentModelDeferred extends Error {}

// 三条后台通道共用退避。一次并发波次的多个故障只延长一次，不重发已提交的任务。
export class ContentModelBackoff {
  private until = 0
  private failures = 0
  private epoch = 0
  private probing = false
  private ready = false

  constructor(
    private readonly report: (code: string, delayMs: number) => void,
    private readonly run = runCodexJson,
    private readonly now = Date.now,
  ) {}

  canStart() {
    return !this.probing && this.now() >= this.until
  }

  execute = async <T>(options: CodexJsonOptions<T>) => {
    if (!this.canStart()) throw new ContentModelDeferred()
    const epoch = this.epoch
    // 启动先用一个真实任务确认连接，重启时也不会立即发起整波请求。
    const probe = !this.ready
    if (probe) this.probing = true
    try {
      const result = await this.run(options)
      if (probe) {
        const status = this.failures ? "recovered" : "ready"
        this.epoch++
        this.failures = 0
        this.until = 0
        this.ready = true
        this.report(status, 0)
      }
      return result
    } catch (error) {
      if (
        epoch === this.epoch &&
        error instanceof CodexRunError &&
        [
          "CONNECTION",
          "AUTHORIZATION",
          "RATE_LIMIT",
          "TIMEOUT",
          "PROCESS_FAILED",
          "SPAWN_FAILED",
          "SPAWN_RESOURCE_UNAVAILABLE",
        ].includes(error.code)
      ) {
        const base =
          error.code === "AUTHORIZATION" || error.code === "RATE_LIMIT" ? 300_000 : 60_000
        const delay = Math.min(1_800_000, base * 2 ** Math.min(this.failures++, 5))
        this.epoch++
        this.ready = false
        this.until = this.now() + delay
        this.report(error.code, delay)
      } else if (probe && epoch === this.epoch) {
        // 输出校验、取消等由原流程记录；连续故障后的探测仍留出间隔。
        this.until = this.now() + 60_000
      }
      throw error
    } finally {
      if (probe) this.probing = false
    }
  }
}

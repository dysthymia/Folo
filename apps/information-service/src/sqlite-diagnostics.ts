import { createHash } from "node:crypto"
import { DatabaseSync, StatementSync } from "node:sqlite"

type SqliteFailure = { code: number; verb?: string; sqlHash: string; frames: string[] }
const failures = new WeakMap<Error, SqliteFailure>()
let installed = false

export function sqliteFailure(error: unknown) {
  return error instanceof Error ? failures.get(error) : undefined
}

// 仅在后台入口启用。出错后采集静态 SQL 的摘要和代码位置，不读 expandedSQL 或绑定值。
export function installWorkerSqliteDiagnostics() {
  if (installed) return
  installed = true
  function wrap(
    prototype: object,
    method: string,
    source: (receiver: object, args: unknown[]) => string,
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)!
    const original = descriptor.value as (...args: unknown[]) => unknown
    Object.defineProperty(prototype, method, {
      ...descriptor,
      value(this: object, ...args: unknown[]) {
        try {
          return Reflect.apply(original, this, args)
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ERR_SQLITE_ERROR" &&
            "errcode" in error &&
            typeof error.errcode === "number" &&
            !failures.has(error)
          ) {
            const sql = source(this, args).trim()
            failures.set(error, {
              code: error.errcode,
              verb: /^(BEGIN|COMMIT|SAVEPOINT|RELEASE|ROLLBACK|SELECT|INSERT|UPDATE|DELETE|PRAGMA|WITH)\b/iu
                .exec(sql)?.[1]
                ?.toUpperCase(),
              sqlHash: createHash("sha256").update(sql).digest("hex").slice(0, 16),
              frames: (error.stack ?? "")
                .split("\n")
                .slice(1, 7)
                .map((line) => /([\w.-]+\.(?:m?js|ts):\d+:\d+)\)?$/u.exec(line)?.[1])
                .filter((frame): frame is string => frame !== undefined),
            })
          }
          throw error
        }
      },
    })
  }
  for (const method of ["exec", "prepare"])
    wrap(DatabaseSync.prototype, method, (_receiver, args) => String(args[0] ?? ""))
  for (const method of ["get", "all", "run"])
    wrap(StatementSync.prototype, method, (receiver) => (receiver as StatementSync).sourceSQL)
}

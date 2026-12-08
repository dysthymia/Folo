import type { DatabaseSync } from "node:sqlite"
import { setTimeout } from "node:timers/promises"

export function sqliteBusyCode(error: unknown): number | undefined {
  const code = error instanceof Error && "errcode" in error ? error.errcode : undefined
  return typeof code === "number" && (code & 255) === 5 ? code : undefined
}

export async function waitForSqliteWrite<T>(
  db: DatabaseSync,
  write: () => T,
  budgetMs?: number,
): Promise<T> {
  const timeout = Number(db.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0)
  const deadline = performance.now() + (budgetMs ?? timeout)
  for (;;) {
    // 只重试同步的本地写入。调用方保证操作可回滚或幂等，等锁时让其他通道继续执行。
    db.exec("PRAGMA busy_timeout=0")
    try {
      return write()
    } catch (error) {
      if (!sqliteBusyCode(error) || performance.now() >= deadline) throw error
    } finally {
      db.exec(`PRAGMA busy_timeout=${timeout}`)
    }
    await setTimeout(Math.min(50, Math.max(0, deadline - performance.now())))
  }
}

export function waitForWorkerSqliteWrite<T>(db: DatabaseSync, write: () => T) {
  return waitForSqliteWrite(db, write, 15_000)
}

export function sqliteWriteTransaction<T>(db: DatabaseSync, operation: () => T): T {
  // 先取得写锁，避免另一连接提交后，当前读快照无法升级为写事务。
  const nested = db.isTransaction
  db.exec(nested ? "SAVEPOINT sqlite_write" : "BEGIN IMMEDIATE")
  try {
    const result = operation()
    db.exec(nested ? "RELEASE sqlite_write" : "COMMIT")
    return result
  } catch (error) {
    db.exec(nested ? "ROLLBACK TO sqlite_write; RELEASE sqlite_write" : "ROLLBACK")
    throw error
  }
}

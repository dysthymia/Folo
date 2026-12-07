import type { DatabaseSync } from "node:sqlite"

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

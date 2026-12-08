import type { DatabaseSync } from "node:sqlite"
import { Worker } from "node:worker_threads"

import { hasSensitiveArticleUrl } from "@follow/information-core"

import { articleRecordUrlKey } from "./article-records-journal"
import { originalUrlIdentity, xPostId } from "./content-identity"

export type ArticleRecordLookup = { id?: string; sourceKey?: string; url?: string }
export type ArchiveEntry = {
  id: string
  sourceKey: string
  sourceTitle?: string
  title: string | null
  url: string | null
}

const kinds = [
  { table: "entries", id: "id", body: "body", owned: false },
  { table: "content_tag_items", id: "item_id", body: "payload", owned: true },
] as const

// 搜索仅投影文章元数据；较大的历史库在用户明确按链接查询时才从独立只读连接扫描。
function archiveQueries(byId: boolean, scoped: boolean) {
  return kinds.map(({ table, id, body, owned }) => {
    const conditions = [
      ...(owned ? ["owner_id=:owner"] : []),
      ...(byId ? [`${id}=:id`] : []),
      ...(scoped ? ["source_key=:source"] : []),
    ]
    return `SELECT source_key AS sourceKey,${id} AS id,json_extract(${body},'$.url') AS url,
      ${byId ? `json_extract(${body},'$.title')` : "NULL"} AS title FROM ${table}
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}${byId ? " LIMIT 101" : ""}`
  })
}

function bindings(sql: string, owner: string, query: ArticleRecordLookup) {
  return {
    ...(sql.includes(":owner") && { owner }),
    ...(query.id && { id: query.id }),
    ...(query.sourceKey && { source: query.sourceKey }),
  }
}

function asEntry(row: Record<string, unknown>): ArchiveEntry {
  return {
    sourceKey: String(row.sourceKey),
    id: String(row.id),
    url: typeof row.url === "string" ? row.url : null,
    title: typeof row.title === "string" ? row.title : null,
  }
}

// 单文件安装包内沿用同一份纯函数。Worker 只接收本机固定 SQL 与参数，不执行链接内容。
const readerSource = `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const original = (${originalUrlIdentity.toString()});
const postId = (${xPostId.toString()});
const sensitive = (${hasSensitiveArticleUrl.toString()});
const db = new DatabaseSync(workerData.path, { readOnly: true, timeout: 1500 });
try {
  db.exec("PRAGMA query_only=ON");
  if (db.prepare("SELECT value FROM metadata WHERE key='owner'").get()?.value !== workerData.owner) throw Error();
  const matches = new Map();
  for (const search of workerData.queries) {
    const title = db.prepare(search.title);
    for (const row of db.prepare(search.sql).iterate(search.params)) {
      if (typeof row.url !== 'string' || row.url.length > 4096) continue;
      const identity = original(row.url);
      if (!identity || sensitive(new URL(row.url))) continue;
      const x = postId({ url: identity });
      if ((x ? 'x:' + x : 'url:' + identity) !== workerData.key) continue;
      const k = JSON.stringify([row.sourceKey,row.id]);
      if (matches.has(k)) continue;
      const meta = title.get({ ...search.params, source: row.sourceKey, id: row.id });
      if (meta) matches.set(k,meta);
      if (matches.size >= 101) break;
    }
    if (matches.size >= 101) break;
  }
  parentPort.postMessage(Array.from(matches.values()));
} finally { db.close(); }
`

export class ArticleArchiveLookup {
  private readonly waiting = new Map<string, Promise<ArchiveEntry[]>>()
  private previous: Promise<unknown> = Promise.resolve()
  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
  ) {}

  async find(owner: string, query: ArticleRecordLookup): Promise<ArchiveEntry[]> {
    if (query.id) {
      return archiveQueries(true, !!query.sourceKey).flatMap((sql) =>
        this.db
          .prepare(sql)
          .all(bindings(sql, owner, query))
          .map(asEntry),
      )
    }
    const key = articleRecordUrlKey(query.url)
    if (!key) return []
    const queries = archiveQueries(false, !!query.sourceKey).map((sql, i) => ({
      sql,
      params: bindings(sql, owner, query),
      title: archiveQueries(true, true)[i],
    }))
    if (this.path === ":memory:") {
      // 测试内存库不能用另一个连接打开，按同样的身份函数和 SQL 投影读取。
      return queries.flatMap(({ sql, params, title }) => {
        const matches: ArchiveEntry[] = []
        for (const row of this.db.prepare(sql).iterate(params)) {
          if (articleRecordUrlKey(typeof row.url === "string" ? row.url : null) !== key) continue
          const entry = this.db
            .prepare(title!)
            .get({ ...params, source: row.sourceKey!, id: row.id! })
          if (entry) matches.push(asEntry(entry))
          if (matches.length >= 101) break
        }
        return matches
      })
    }
    const lookup = JSON.stringify([owner, key, query.sourceKey])
    const ongoing = this.waiting.get(lookup)
    if (ongoing) return ongoing
    if (this.waiting.size >= 8) throw new Error("article_record_lookup_busy")
    const task = this.previous
      .catch(() => {})
      .then(
        () =>
          new Promise<ArchiveEntry[]>((resolve, reject) => {
            const worker = new Worker(readerSource, {
              eval: true,
              execArgv: [],
              workerData: { path: this.path, key, owner, queries },
            })
            worker.once("message", (rows: ArchiveEntry[]) => resolve(rows))
            worker.once("error", reject)
            worker.once("exit", () => reject(new Error("article_record_lookup_unavailable")))
          }),
      )
      .finally(() => this.waiting.delete(lookup))
    this.previous = task
    this.waiting.set(lookup, task)
    return task
  }
}

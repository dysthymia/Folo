import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { afterEach, expect, it } from "vitest"

import type { ArticleRecordWrite } from "./article-records-journal"
import {
  ArticleRecordsJournal,
  articleRecordUrlKey,
  safeArticleRecordText,
} from "./article-records-journal"

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folo-article-journal-"))
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }))
  const path = join(dir, "records.sqlite")
  const journal = new ArticleRecordsJournal(path)
  cleanup.push(() => journal.close())
  return { dir, path, journal }
}
const a = {
  id: "gemini-1",
  sourceKey: "feed/reader",
  url: "https://news.test/item?v=2&utm_medium=rss",
}
const b = { id: "gemini-2", sourceKey: "feed/other", url: "https://news.test/item?v=2" }
const write: ArticleRecordWrite = {
  stage: "tags",
  status: "completed",
  refs: [a, b],
  batchId: "batch-1",
  callId: "call-1",
  startedAt: 1000,
  durationMs: 234,
  version: "v1",
  rule: "content",
  model: "fixture-model",
  rawResponse: '{ "items": [{"key":"a","labels":["AI"]}] }',
  usage: { input_tokens: 32, output_tokens: 16 },
}

it("批次回执只存一次，同链接跨来源、重试、用户与来源身份可区分", async () => {
  const { path, journal } = fixture()
  journal.record("owner", {
    ...write,
    refs: [{ ...a, parsed: { label: "AI" }, action: "已打标" }, b],
  })
  journal.record("owner", {
    ...write,
    version: "v2",
    status: "failed",
    reason: "超时",
    rawResponse: undefined,
    refs: [a],
  })
  journal.record("other", { ...write, refs: [a] })
  const records = await journal.read("owner", a.sourceKey, a.id)
  expect(records).toHaveLength(2)
  expect(records[0]).toMatchObject({
    status: "failed",
    version: "v2",
    reason: "超时",
    rawResponseState: "missing",
  })
  expect(records[1]).toMatchObject({
    ref: { parsed: { label: "AI" }, action: "已打标" },
    rawResponse: write.rawResponse,
    rawResponseState: "stored",
    usage: write.usage,
  })
  expect(await journal.read("owner", b.sourceKey, a.id)).toEqual([])
  expect(await journal.read("unknown", a.sourceKey, a.id)).toEqual([])
  expect(
    await journal.find("owner", { url: "https://news.test/item?utm_source=x&v=2" }),
  ).toHaveLength(2)
  expect(
    await journal.find("owner", { id: b.id, url: a.url, sourceKey: b.sourceKey }),
  ).toHaveLength(1)
  expect(await journal.find("owner", { url: "https://news.test/item?v=3" })).toEqual([])
  expect(await journal.find("other", { id: b.id })).toEqual([])
  expect(await journal.find("owner", {})).toEqual([])
  await journal.close()
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    expect(db.prepare("select count(*) n from batches").get()?.n).toBe(3)
    expect(db.prepare("select count(*) n from refs").get()?.n).toBe(4)
    expect(
      db.prepare("select payload from refs where payload like '%fixture-model%'").all(),
    ).toEqual([])
  } finally {
    db.close()
  }
  expect(statSync(path).mode & 0o777).toBe(0o600)
  // 跨进程重开后仍保留两次应用，每次的版本和当时的状态分别可读。
  const reopened = new ArticleRecordsJournal(path)
  cleanup.push(() => reopened.close())
  expect((await reopened.read("owner", a.sourceKey, a.id)).map((row) => row.version)).toEqual([
    "v2",
    "v1",
  ])
})

it("X/Twitter 的同一原帖可跨域检索，业务版本和签名地址不会串到另一条", async () => {
  const { journal } = fixture()
  const input = { ...a, url: "https://mobile.twitter.com/some/status/1234?utm_source=rss" }
  journal.record("owner", { ...write, refs: [input] })
  expect(await journal.find("owner", { url: "https://x.com/else/status/1234" })).toHaveLength(1)
  journal.record("owner", { ...write, refs: [{ ...a, url: "javascript:fixture-confidential" }] })
  expect((await journal.read("owner", a.sourceKey, a.id))[0]?.ref.url).toBeUndefined()
  for (const url of [
    "file:///tmp/article",
    "https://who:password@news.test/item",
    "https://news.test/item?X-Amz-Credential=secret",
    "https://news.test/",
  ])
    expect(articleRecordUrlKey(url)).toBeNull()
})

it("越界、带认证或推理的回执不落盘，结构化解析和用量经独立过滤", async () => {
  const { journal, path } = fixture()
  const secret = "fixture-confidential-abcdef"
  const inputs = [
    `{"headers":{"X-Custom":"${secret}"}}`,
    `{"token":"${secret}"}`,
    `HTTP status 401\nAuthorization: Bearer ${secret}`,
    `{"answer":"ok", "rea\\u0073oning_content":"${secret}"}`,
    `<think>${secret}</think>approved`,
    `{"type":"reasoning","content":"${secret}"}`,
    `{"broken": "field", user "${secret}"`,
    `review https://name:${secret}@t.test/item?code=${secret}`,
    "x".repeat(32769) + secret,
  ]
  for (const [i, raw] of inputs.entries()) {
    journal.record("owner", {
      ...write,
      callId: `p${i}`,
      rawResponse: raw,
      parsed: {
        headers: { any: secret },
        nested: { accessToken: secret },
        clean: "ok",
        more: [{ type: "reasoning", text: secret }],
      },
      usage: { input_tokens: 3, token: secret },
      refs: [
        {
          ...a,
          inputSummary: `source https://t.test/i?foo=${secret}`,
          url: `https://t.test/a?token=${secret}`,
        },
      ],
    })
  }
  const rows = await journal.read("owner", a.sourceKey, a.id)
  expect(rows).toHaveLength(inputs.length)
  expect(JSON.stringify(rows)).not.toContain(secret)
  expect(rows[0]).toMatchObject({ truncated: true, rawResponseState: "truncated" })
  expect(rows[1]).toMatchObject({
    rawResponseState: "redacted",
    rawResponse: "review https://t.test/item",
  })
  expect(rows.slice(2).every((row) => row.rawResponseState === "withheld")).toBe(true)
  expect(rows[0]?.parsed).toMatchObject({ clean: "ok" })
  expect(rows[0]?.usage).toEqual({ input_tokens: 3 })
  await journal.close()
  expect(readFileSync(path).includes(Buffer.from(secret))).toBe(false)
  expect(safeArticleRecordText('{"answer":"ok"}').text).toBe('{"answer":"ok"}')
})

it("40篇标签和事件同一波不丢回执，极端积压限流，等待者可排空", async () => {
  const { journal } = fixture()
  for (let n = 0; n < 40; n++) {
    const refs = [{ ...a, id: `a-${n}` }]
    journal.record("owner", { ...write, refs })
    journal.record("owner", { ...write, stage: "event", refs })
  }
  journal.record("owner", write)
  expect(journal.diagnostics()).toMatchObject({ queued: 81, dropped: 0 })
  expect(await journal.read("owner", a.sourceKey, "a-39")).toHaveLength(2)
  expect(journal.diagnostics()).toMatchObject({ stored: 81, queued: 0, failed: 0 })
  for (let i = 0; i < 300; i++) journal.record("owner", write)
  expect(journal.diagnostics()).toMatchObject({ queued: 256, dropped: 44 })
  await journal.close()
  expect(journal.diagnostics()).toMatchObject({ stored: 337, queued: 0 })
})

it("主库写锁不影响记录，sidecar 写锁故障只计数，核心写入照常继续", async () => {
  const { journal, dir, path } = fixture()
  const main = new DatabaseSync(join(dir, "main.sqlite"))
  let side: DatabaseSync | undefined
  try {
    main.exec("create table original (id text); begin immediate; insert into original values ('a')")
    journal.record("owner", write)
    expect(await journal.read("owner", a.sourceKey, a.id)).toHaveLength(1)
    side = new DatabaseSync(path)
    side.exec("begin immediate")
    journal.record("owner", { ...write, status: "failed" })
    main.exec("insert into original values ('b'); commit")
    expect(main.prepare("select count(*) n from original").get()?.n).toBe(2)
    expect(await journal.read("owner", a.sourceKey, a.id)).toHaveLength(1)
    expect(journal.diagnostics()).toMatchObject({ stored: 1, failed: 1 })
    side.exec("rollback")
    journal.record("owner", write)
    expect(await journal.read("owner", a.sourceKey, a.id)).toHaveLength(2)
  } finally {
    main.close()
    side?.close()
  }
})

it("误给业务库路径时拒绝新建记录表，写入异常与读取不可用可以区分", async () => {
  const { path, journal } = fixture()
  const main = new DatabaseSync(path)
  try {
    main.exec("create table business(id text)")
    journal.record("owner", write)
    await expect(journal.read("owner", a.sourceKey, a.id)).rejects.toThrow("暂时不可用")
    expect(journal.diagnostics()).toMatchObject({ failed: 1 })
    expect(main.prepare("select name from sqlite_schema").all()).toEqual([{ name: "business" }])
  } finally {
    main.close()
  }
})

it("重开清理过期批次和关联，超过容量的回执只逐批回收最旧项", async () => {
  const { path, journal } = fixture()
  journal.record("owner", write)
  journal.record("owner", { ...write, refs: [{ ...a, id: "fresh" }] })
  await journal.close()
  const db = new DatabaseSync(path)
  try {
    db.prepare("update batches set recorded_at=0 where id=1").run()
    // 使用独立测试库制造配额边界，运行正常写入路径验收清理。
    db.exec(
      "with recursive n(i) as (select 1 union all select i+1 from n where i<10000) insert into batches(recorded_at,payload,bytes) select 17000000000000,'{}',2 from n",
    )
  } finally {
    db.close()
  }
  const next = new ArticleRecordsJournal(path)
  cleanup.push(() => next.close())
  expect(await next.read("owner", a.sourceKey, a.id)).toEqual([])
  expect(await next.read("owner", a.sourceKey, "fresh")).toHaveLength(1)
  next.record("owner", { ...write, refs: [{ ...a, id: "new" }] })
  expect(await next.read("owner", a.sourceKey, "new")).toHaveLength(1)
  expect(await next.read("owner", a.sourceKey, "fresh")).toEqual([])
  await next.close()
  const audit = new DatabaseSync(path, { readOnly: true })
  try {
    expect(Number(audit.prepare("select count(*) n from batches").get()?.n)).toBeLessThanOrEqual(
      10000,
    )
    expect(audit.prepare("select count(*) n from refs").get()?.n).toBe(1)
  } finally {
    audit.close()
  }
})

it("字节配额先回收旧大批次，即使只有两条也保留最新回执", async () => {
  const { path, journal } = fixture()
  journal.record("owner", write)
  await journal.close()
  const db = new DatabaseSync(path)
  try {
    // 以触发器写入已占用的模拟字节，避免测试生成几十兆正文。
    db.exec("delete from batches")
    db.prepare("insert into batches(recorded_at,payload,bytes) values(?,?,?)").run(
      Date.now(),
      "{}",
      24 * 1024 * 1024,
    )
  } finally {
    db.close()
  }
  const next = new ArticleRecordsJournal(path)
  cleanup.push(() => next.close())
  next.record("owner", write)
  expect(await next.read("owner", a.sourceKey, a.id)).toHaveLength(1)
})

it("大回执按累计字节先于数量限流，大小标记与查询深度均可核对", async () => {
  const { journal } = fixture()
  for (let i = 0; i < 120; i++)
    journal.record("owner", { ...write, rawResponse: "a".repeat(32000) })
  const stats = journal.diagnostics()
  expect(stats.queuedBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
  expect(stats.dropped).toBeGreaterThan(0)
  expect(stats.queued).toBeLessThan(100)
  await journal.read("owner", a.sourceKey, a.id)
  for (let i = 0; i < 120; i++) journal.record("owner", { ...write, callId: String(i) })
  const rows = await journal.read("owner", a.sourceKey, a.id)
  expect(rows).toHaveLength(100)
  expect(rows[0]?.callId).toBe("119")
})

it("纯查阅不建库或清理磁盘，另一个写入者提交后同一阅读实例可见", async () => {
  const { journal, path } = fixture()
  expect(await journal.find("owner", { url: a.url })).toEqual([])
  expect(await journal.read("owner", a.sourceKey, a.id)).toEqual([])
  expect(existsSync(path)).toBe(false)
  const external = new ArticleRecordsJournal(path)
  external.record("owner", write)
  await external.close()
  const persisted = readFileSync(path)
  expect(await journal.read("owner", a.sourceKey, a.id)).toHaveLength(1)
  expect(await journal.find("owner", { url: a.url })).toHaveLength(2)
  expect(readFileSync(path).equals(persisted)).toBe(true)
  const moveTime = new DatabaseSync(path)
  moveTime.exec("update batches set recorded_at=0")
  moveTime.close()
  const expired = readFileSync(path)
  expect(await journal.read("owner", a.sourceKey, a.id)).toEqual([])
  expect(readFileSync(path).equals(expired)).toBe(true)
  // 对这个实例而言这是首次真正写入，此时才允许迁移并清理过期批次。
  journal.record("owner", write)
  expect(await journal.read("owner", a.sourceKey, a.id)).toHaveLength(1)
  const verify = new DatabaseSync(path, { readOnly: true })
  try {
    expect(verify.prepare("select count(*) n from batches").get()?.n).toBe(1)
  } finally {
    verify.close()
  }
})

it("只读已有错误库时报告不可用，空内存日志第一次读取不妨碍晚到写入", async () => {
  const { journal, path } = fixture()
  const foreign = new DatabaseSync(path)
  foreign.exec("create table existing (id integer)")
  foreign.close()
  const bytes = readFileSync(path)
  await expect(journal.find("owner", { id: a.id })).rejects.toThrow("暂时不可用")
  expect(readFileSync(path).equals(bytes)).toBe(true)
  const mem = new ArticleRecordsJournal(":memory:")
  cleanup.push(() => mem.close())
  expect(await mem.read("owner", a.sourceKey, a.id)).toEqual([])
  mem.record("owner", write)
  expect(await mem.read("owner", a.sourceKey, a.id)).toHaveLength(1)
})

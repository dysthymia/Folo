import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { CodexJsonOptions } from "./codex"
import { runContentTagWorker } from "./content-tags-worker"
import type { FoloReader, Source } from "./folo"
import { refreshSourceSnapshot } from "./processing-source-sync"
import { installWorkerSqliteDiagnostics, sqliteFailure } from "./sqlite-diagnostics"
import { afterSqliteCommit, sqliteWriteTransaction } from "./sqlite-write"
import { Store } from "./store"
import { runWorkerLoop } from "./worker-lifecycle"

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "folo-worker-write-"))
  const path = join(directory, "worker.sqlite")
  const store = new Store(path)
  store.bindOwner("owner")
  const writer = new DatabaseSync(path, { timeout: 0 })
  return {
    store,
    writer,
    async close() {
      writer.close()
      await store.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

const source: Source = {
  title: "测试来源",
  kind: "feed",
  key: "feed/test",
  id: "test",
  view: 0,
  category: null,
}

it("主 worker 读完来源后等写锁时仍推进其他通道，清单和成功回执一起写入", async () => {
  const { store, writer, close } = fixture()
  const controller = new AbortController()
  // 模拟竞争连接暂时占用写锁。释放定时器也必须能在此事件循环中运行。
  writer.exec("BEGIN IMMEDIATE")
  const release = setTimeout(() => writer.exec("ROLLBACK"), 120)
  const sources = vi.fn(async () => [source])
  const tick = vi.fn(async () => {})
  try {
    const reader = { session: async () => ({ ownerId: "owner" }), sources } as unknown as FoloReader
    await runWorkerLoop({
      signal: controller.signal,
      recover: () => {},
      runJob: async () => {},
      runProcessing: async () => {},
      shouldReload: () => false,
      idleMs: 10,
      lanes: [
        async function inventory() {
          const result = await refreshSourceSnapshot(store, async () => reader, controller.signal)
          expect(result.snapshot).toBe("fresh")
          controller.abort()
        },
        tick,
      ],
    })
    expect(tick.mock.calls.length).toBeGreaterThan(1)
    expect(sources).toHaveBeenCalledOnce()
    expect(store.sources()).toEqual([source])
    expect(store.sourceSync.inventoryStatus()).toMatchObject({ snapshot: "fresh", failure: null })
  } finally {
    clearTimeout(release)
    await close()
  }
})

it("标签模型返回后遇到写锁，只重试本地发布并保留单份运行记录", async () => {
  const { store, writer, close } = fixture()
  const item = {
    id: "item",
    sourceKey: source.key,
    title: "本机标签回归测试",
    description: "检验已返回标签能在另一连接释放锁后提交",
    url: "https://example.test/item",
    publishedAt: new Date().toISOString(),
    read: false,
  }
  let release: ReturnType<typeof setTimeout> | undefined
  try {
    store.replaceSources([source])
    const draft = store.automation.draft()
    const saved = store.automation.saveDraft(
      {
        ...draft.config,
        formatVersion: 5,
        rules: [
          {
            id: "tags",
            ownerId: "owner",
            name: "测试标签规则",
            enabled: true,
            order: 0,
            version: 1,
            executionLocation: "processing_service",
            when: { all: true },
            actions: [{ type: "ai_classify", engine: "content", tagIds: ["topic:ai"] }],
          },
        ],
      },
      draft.revision,
    )
    store.automation.publish(saved.revision, { mode: "future" }, randomUUID())
    store.schedule.save(
      {
        scope: { mode: "rules" },
        sourceKeys: [],
        historySince: "2020-01-01T00:00:00Z",
        timeZone: "UTC",
        enabled: true,
      },
      0,
    )
    store.contentTags.enqueue([item])
    const config = new AIConfigStore("/unused-folo-worker-write.json")
    vi.spyOn(config, "read").mockResolvedValue({ provider: "codex", model: "fixture" })
    vi.spyOn(config, "execution").mockResolvedValue(undefined)
    const recordRun = store.contentTags.recordRun.bind(store.contentTags)
    vi.spyOn(store.contentTags, "recordRun").mockImplementationOnce((...args) => {
      recordRun(...args)
      writer.exec("BEGIN IMMEDIATE")
      release = setTimeout(() => writer.exec("ROLLBACK"), 120)
    })
    let calls = 0
    const execute = async <T>(request: CodexJsonOptions<T>) => {
      calls++
      const result: unknown = {
        items: [
          {
            key: "0",
            labels: [{ id: null, name: "并发标签" }],
            roundup: { topic: null, section: null, people: [], organizations: [] },
          },
        ],
      }
      if (!request.validate(result)) throw new Error("invalid_fixture")
      return { result, model: "fixture", durationMs: 1, usage: null, toolCalls: 0 }
    }
    await expect(
      runContentTagWorker({
        tags: store.contentTags,
        aiConfig: config,
        runtimeDir: "/unused-folo-worker-write",
        signal: new AbortController().signal,
        waitForWrite: (write) => store.waitForWrite(write),
        execute,
      }),
    ).resolves.toMatchObject({ processed: 1, failed: 0 })
    expect(calls).toBe(1)
    expect(store.contentTags.query([item])[0]).toMatchObject({
      status: "ready",
      labels: [{ name: "并发标签" }],
    })
    expect(writer.prepare("SELECT count(*) AS n FROM content_tag_runs").get()?.n).toBe(1)
    // 等锁重试只提交一次；外层事务成功后，单篇也能查到最终应用动作。
    const applied = (await store.articleJournal.read("owner", item.sourceKey, item.id)).filter(
      (row) => row.stage === "tags" && row.action === "已应用标签",
    )
    expect(applied).toHaveLength(1)
  } finally {
    clearTimeout(release)
    await close()
  }
})

it("保存点回滚只撤销该段处理记录，最外层回滚不发布任何动作", () => {
  const db = new DatabaseSync(":memory:")
  const applied: string[] = []
  const wave = () => {
    afterSqliteCommit(db, () => applied.push("首条"))
    expect(() =>
      sqliteWriteTransaction(db, () => {
        afterSqliteCommit(db, () => applied.push("已回滚"))
        throw new Error("取消子批")
      }),
    ).toThrow("取消子批")
    sqliteWriteTransaction(db, () => afterSqliteCommit(db, () => applied.push("末条")))
    expect(applied).toEqual([])
  }
  try {
    expect(() =>
      sqliteWriteTransaction(db, () => {
        wave()
        throw new Error("取消整批")
      }),
    ).toThrow("取消整批")
    expect(applied).toEqual([])
    sqliteWriteTransaction(db, wave)
    expect(applied).toEqual(["首条", "末条"])
  } finally {
    db.close()
  }
})

it("写锁日志记录语句摘要和位置，隐藏 SQL 文本及绑定值", async () => {
  installWorkerSqliteDiagnostics()
  const { writer, close } = fixture()
  const file = String(writer.prepare("PRAGMA database_list").get()?.file)
  const other = new DatabaseSync(file, { timeout: 0 })
  const sql = "INSERT INTO metadata VALUES('private-query-literal',?)"
  try {
    const statement = other.prepare(sql)
    writer.exec("BEGIN IMMEDIATE")
    try {
      statement.run("private-bound-value")
      throw new Error("fixture_expected_busy")
    } catch (error) {
      const diagnostic = sqliteFailure(error)
      expect(diagnostic).toMatchObject({
        code: 5,
        verb: "INSERT",
        sqlHash: createHash("sha256").update(sql).digest("hex").slice(0, 16),
      })
      expect(diagnostic?.frames.length).toBeGreaterThan(0)
      expect(JSON.stringify(diagnostic)).not.toContain("private")
    }
  } finally {
    other.close()
    await close()
  }
})

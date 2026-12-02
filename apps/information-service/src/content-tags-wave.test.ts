import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { CodexJsonOptions } from "./codex"
import { ContentModelDeferred } from "./content-model-backoff"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"
import type { ContentTagReviewLabel } from "./content-tags-worker"
import {
  contentTagReconciliationPrompt,
  contentTagsPrompt,
  prepareContentTagReviewLabels,
  runContentTagWorker,
} from "./content-tags-worker"

const connections: DatabaseSync[] = []
const entry = (id: string): ContentTagEntry => ({
  id,
  sourceKey: "feed/source",
  title: "奥特曼谈ChatGPT增长与算力投入",
  description: "奥特曼访谈",
  content: null,
  url: `https://example.com/${id}`,
  publishedAt: "2020-01-01T00:00:00Z",
  read: false,
})
const setup = (count: number) => {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner = "owner"
  const tags = new ContentTagStore(db, () => owner)
  const entries = Array.from({ length: count }, (_, index) => entry(String(index).padStart(2, "0")))
  tags.enqueue(entries)
  const aiConfig = new AIConfigStore("/tmp/folo-wave-test-no-config.json")
  vi.spyOn(aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
  vi.spyOn(aiConfig, "execution").mockResolvedValue(undefined)
  return {
    db,
    tags,
    entries,
    aiConfig,
    changeOwner: () => {
      owner = "another"
    },
  }
}
const response = <T>(result: unknown) => ({
  result: result as T,
  model: "test",
  durationMs: 1,
  toolCalls: 0,
  usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 },
})
const output = (count: number, name: string, id: string | null = null) => ({
  items: Array.from({ length: count }, (_, index) => ({
    key: String(index),
    labels: [{ id, name }],
  })),
})
// 从真实提示取审阅行，覆盖语境行和独立历史锚点的完整返回协议。
const reviewRows = (prompt: string): ContentTagReviewLabel[] =>
  JSON.parse(prompt.split("待审标签：")[1]!.split("\n")[0]!)
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const db of connections.splice(0)) db.close()
})

describe("五批标签波次", () => {
  it("退避拒绝的未发送任务保留原入队时间和待处理状态", async () => {
    const { tags, entries, db, aiConfig } = setup(9)
    const before = db
      .prepare("SELECT item_id,updated_at FROM content_tag_items ORDER BY item_id")
      .all()
    const report = await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/unused-folo-backoff",
      signal: new AbortController().signal,
      execute: async () => {
        throw new ContentModelDeferred()
      },
    })
    expect(report).toEqual({ processed: 0, failed: 0, deferred: 9 })
    expect(tags.query(entries).map(({ status }) => status)).toEqual(entries.map(() => "pending"))
    expect(
      db.prepare("SELECT item_id,updated_at FROM content_tag_items ORDER BY item_id").all(),
    ).toEqual(before)
    expect(db.prepare("SELECT count(*) AS n FROM content_tag_runs").get()?.n).toBe(0)
  })

  it("生成与跨批整理均优先使用可复用主标签，并区分不同指标口径", () => {
    // 两阶段共享约束，避免校准重新按一次金额或方向拆分主标签。
    for (const prompt of [contentTagsPrompt([], []), contentTagReconciliationPrompt([], [], [])]) {
      expect(prompt).toContain("第一个是主标签")
      expect(prompt).toContain("美国现货比特币ETF资金流向")
      expect(prompt).toContain("总流入、总流出和净流量要分清")
      expect(prompt).toContain("不要用旧ID承载不同范围的新名字")
    }
  })

  it("逐篇校准主次位置，复用指标主标签并只给独立报告保留细标签", async () => {
    const { tags, entries, aiConfig } = setup(1)
    const oldName = "美国现货比特币ETF 11月净流出53.9亿美元"
    tags.finish(tags.claim()[0]!, [{ id: null, name: oldName }])
    const old = tags.query(entries)[0]!.labels[0]!
    const next = [
      { ...entry("flow-a"), title: "美国现货比特币ETF月度净流出57.8亿美元" },
      { ...entry("flow-b"), title: "机构发布美国现货比特币ETF流向归因报告" },
    ]
    tags.enqueue(next)
    const topic = { id: null, name: "美国现货比特币ETF资金流向" }
    const detail = { id: null, name: "机构ETF流向归因报告" }
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        // 初次返回两个相同的细名；校准需要分别处理两个位置，并保留原历史锚点。
        if (++calls === 1) {
          const fine = { id: null, name: old.name }
          return response<T>({ items: ["0", "1"].map((key) => ({ key, labels: [fine, fine] })) })
        }
        const rows = reviewRows(options.prompt).filter(({ source }) => source === "generated")
        expect(rows.map(({ role }) => role)).toEqual(["primary", "detail", "primary", "detail"])
        return response<T>({
          labels: rows.map(({ key, role, context }) => ({
            key,
            ...(role === "detail" && context?.title.includes("报告") ? detail : topic),
          })),
        })
      },
    })
    // 第一篇两个位置被归一，第二篇保留独立报告；历史金额快讯仍指向原来的 ID。
    expect(calls).toBe(2)
    const [brief, report] = tags.query(next)
    expect(brief!.labels).toEqual([{ id: expect.any(String), name: topic.name }])
    expect(report!.labels).toEqual([
      brief!.labels[0],
      { id: expect.any(String), name: detail.name },
    ])
    expect(tags.query(entries)[0]!.labels).toEqual([old])
  })

  it("五批各八篇先并发，四十篇在跨批审阅后一次发布，第41篇留待下一波", async () => {
    const { tags, entries, db, aiConfig } = setup(41)
    vi.mocked(aiConfig.read).mockResolvedValue({
      provider: "codex",
      model: "test",
      reasoningEffort: "high",
    })
    const calls: CodexJsonOptions<unknown>[] = []
    const generations = Array.from({ length: 5 }, () => deferred<unknown>())
    const review = deferred<unknown>()
    const timing = vi.fn<NonNullable<Parameters<typeof runContentTagWorker>[0]["reportTiming"]>>()
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      const index = calls.length
      calls.push(options)
      const result = await (index < 5 ? generations[index]!.promise : review.promise)
      return response<T>(result)
    }
    const running = runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
      reportTiming: timing,
    })
    await vi.waitFor(() => expect(calls).toHaveLength(5))
    expect(
      calls.every(
        (call) =>
          call.concurrencyLimit === 5 &&
          call.reasoningEffort === "high" &&
          call.timeoutMs === 120_000,
      ),
    ).toBe(true)
    expect(calls.map((call) => call.telemetry?.uniqueDocumentCount)).toEqual([8, 8, 8, 8, 8])
    for (let index = 0; index < 4; index++)
      generations[index]!.resolve(output(8, index % 2 ? "奥特曼采访" : "奥特曼访谈"))
    await vi.waitFor(() =>
      expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_runs").get()?.n).toBe(4),
    )
    expect(tags.query(entries).filter((item) => item.status === "ready")).toHaveLength(0)
    generations[4]!.resolve(output(8, "奥特曼访谈"))
    await vi.waitFor(() => expect(calls).toHaveLength(6))
    expect(calls[5]!.reasoningEffort).toBe("high")
    expect(tags.query(entries).filter((item) => item.status === "running")).toHaveLength(40)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_members").get()?.n).toBe(0)
    expect(calls[5]!.prompt).toContain("不要仅因同一机构、主题交叉而合并")
    review.resolve({
      labels: [
        { key: "0", id: null, name: "奥特曼访谈" },
        { key: "1", id: null, name: "奥特曼访谈" },
      ],
    })
    await expect(running).resolves.toEqual({ processed: 40, failed: 0 })
    const wave = timing.mock.calls[0]![0]
    expect(wave.batches.flatMap(({ items }) => items)).toHaveLength(40)
    expect(
      wave.batches.every((batch) =>
        batch.items.every(
          (item) => item.queuedAt! <= item.claimedAt! && item.claimedAt! <= batch.returnedAt,
        ),
      ),
    ).toBe(true)
    expect(wave.calibration?.returnedAt).toBeLessThanOrEqual(wave.publishedAt)
    const ready = tags.query(entries).filter((item) => item.status === "ready")
    expect(ready).toHaveLength(40)
    expect(new Set(ready.flatMap((item) => item.labels.map((label) => label.id))).size).toBe(1)
    expect(tags.query(entries).filter((item) => item.status === "pending")).toHaveLength(1)
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM content_tag_runs WHERE usage IS NOT NULL").get()?.n,
    ).toBe(6)
    expect(
      db.prepare("SELECT status FROM content_tag_runs ORDER BY rowid DESC LIMIT 1").get()?.status,
    ).toBe("reconciliation_completed")
  })

  it("审阅失败保留已付费标签并记录失败，各批同名精确归一且不自动再生成", async () => {
    const { tags, entries, db, aiConfig } = setup(16)
    let calls = 0
    const execute = async <T>() => {
      if (++calls === 3) throw new Error("review_timeout")
      return response<T>(output(8, calls === 1 ? "奥特曼访谈" : "奥特曼采访"))
    }
    const options = {
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    }
    await expect(runContentTagWorker(options)).resolves.toEqual({ processed: 16, failed: 0 })
    expect(tags.query(entries).every((item) => item.status === "ready")).toBe(true)
    expect(
      new Set(tags.query(entries).flatMap((item) => item.labels.map((label) => label.id))).size,
    ).toBe(2)
    expect(
      db.prepare("SELECT status FROM content_tag_runs ORDER BY rowid DESC LIMIT 1").get()?.status,
    ).toBe("reconciliation_failed")
    await expect(runContentTagWorker(options)).resolves.toBeNull()
    expect(calls).toBe(3)
  })

  it("复用的历史近义ID仍统一审阅，同时保留不同产品版本事件", async () => {
    const { tags, entries, aiConfig } = setup(4)
    const names = ["Tether持仓", "Tether美股敞口", "OpenAI GPT-5.1发布", "OpenAI GPT-5.2发布"]
    for (const [index, job] of tags.claim().entries())
      tags.finish(job, [{ id: null, name: names[index]! }])
    const known = tags.query(entries).map((item) => item.labels[0]!)
    const next = Array.from({ length: 16 }, (_, index) => ({
      ...entry(`next-${index}`),
      title: "Tether持仓与OpenAI模型发布",
    }))
    tags.enqueue(next)
    let calls = 0
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      const index = calls++
      if (index < 2)
        return response<T>({
          items: Array.from({ length: 8 }, (_, key) => ({
            key: String(key),
            labels: [known[index], known[index + 2]],
          })),
        })
      expect(options.prompt).toContain("具体产品版本、不同事件")
      return response<T>({
        labels: reviewRows(options.prompt).map((label) => ({
          key: label.key,
          ...(label.name.startsWith("OpenAI") ? { id: label.id, name: label.name } : known[0]),
        })),
      })
    }
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    })
    expect(calls).toBe(3)
    const ready = tags.query(next)
    expect(
      ready.every((item) => item.status === "ready" && item.labels[0]!.id === known[0]!.id),
    ).toBe(true)
    expect(
      new Set(ready.flatMap((item) => item.labels.slice(1).map((label) => label.name))),
    ).toEqual(new Set([names[2], names[3]]))
    tags.enqueue([entry("invalid")])
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>() => response<T>(output(1, "错误引用", "unknown-id")),
    })
    expect(tags.query([entry("invalid")])[0]!.status).toBe("failed")
    expect(tags.claim()).toHaveLength(0)
  })

  it("有效已知标签不能被近义新名重建，同组新标签一起沿用历史ID", async () => {
    const { tags, entries, aiConfig } = setup(1)
    tags.finish(tags.claim()[0]!, [{ id: null, name: "Tether美股持仓" }])
    const known = tags.query(entries)[0]!.labels[0]!
    const next = Array.from({ length: 16 }, (_, index) => ({
      ...entry(`anchor-${index}`),
      title: "Tether披露美股持仓",
    }))
    tags.enqueue(next)
    let calls = 0
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      const index = calls++
      expect(options.prompt).toContain("必须复用原id和原name")
      expect(options.prompt).toContain("不得仅为偏好的措辞另建近义新标签")
      if (index < 2)
        return response<T>(
          output(8, index ? "Tether美股敞口" : known.name, index ? null : known.id),
        )
      return response<T>({
        labels: reviewRows(options.prompt).map((label) => ({
          key: label.key,
          id: null,
          name: "Tether美股敞口",
        })),
      })
    }
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    })
    expect(calls).toBe(3)
    expect(
      tags
        .query(next)
        .every(
          (item) =>
            item.status === "ready" &&
            item.labels[0]!.id === known.id &&
            item.labels[0]!.name === known.name,
        ),
    ).toBe(true)
    expect(tags.query(entries)[0]!.labels[0]).toEqual(known)
  })

  it("全新标签与候选锚点一起审阅，近义新名复用历史ID且保留不同版本", async () => {
    const { tags, entries, aiConfig } = setup(3)
    const names = ["Tether美股持仓", "OpenAI GPT-5.1发布", "OpenAI GPT-5.2发布"]
    for (const [index, job] of tags.claim().entries())
      tags.finish(job, [{ id: null, name: names[index]! }])
    const known = tags.query(entries).map((item) => item.labels[0]!)
    const generated = [
      { id: null, name: "Tether美国股票投资敞口" },
      { id: null, name: names[1]! },
      { id: null, name: "Tether美股敞口" },
      { id: null, name: names[2]! },
    ]
    const reviewLabels = prepareContentTagReviewLabels(generated, known)
    expect(reviewLabels).toHaveLength(7)
    const next = Array.from({ length: 16 }, (_, index) => ({
      ...entry(`all-new-${index}`),
      title: "Tether美股持仓与OpenAI GPT模型发布",
    }))
    tags.enqueue(next)
    let calls = 0
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      const index = calls++
      if (index < 2)
        return response<T>({
          items: Array.from({ length: 8 }, (_, key) => ({
            key: String(key),
            labels: generated.slice(index * 2, index * 2 + 2),
          })),
        })
      expect(options.prompt).toContain('"source":"existing"')
      expect(options.prompt).toContain("两者必须一起比较、一起分组")
      expect(options.prompt).toContain("持仓/投资敞口")
      expect(options.prompt).toContain("必要版本、不同事实事件仍须分开")
      return response<T>({
        labels: reviewLabels.map((label) => {
          const version = known.find(
            (item) => item.name === label.name && item.name.startsWith("OpenAI"),
          )
          return {
            key: label.key,
            id: version?.id ?? null,
            name: version?.name ?? "Tether美股敞口",
          }
        }),
      })
    }
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    })
    expect(calls).toBe(3)
    const ready = tags.query(next)
    expect(
      ready.every(
        (item) =>
          item.status === "ready" &&
          item.labels[0]!.id === known[0]!.id &&
          item.labels[0]!.name === known[0]!.name,
      ),
    ).toBe(true)
    expect(new Set(ready.flatMap((item) => item.labels.slice(1).map((label) => label.id)))).toEqual(
      new Set([known[1]!.id, known[2]!.id]),
    )
    expect(tags.query(entries).map((item) => item.labels[0]!.id)).toEqual(
      known.map((item) => item.id),
    )
  })

  it("审阅集合最多八十个生成标签加四十个候选，不重复添加已有锚点", () => {
    const generated = Array.from({ length: 100 }, (_, index) => ({
      id: null,
      name: `生成标签${index}`,
    }))
    const candidates = Array.from({ length: 100 }, (_, index) => ({
      id: `known-${index}`,
      name: `历史标签${index}`,
    }))
    const bounded = prepareContentTagReviewLabels(generated, candidates)
    expect(bounded).toHaveLength(120)
    expect(bounded.filter((item) => item.source === "generated")).toHaveLength(80)
    expect(bounded.filter((item) => item.source === "existing")).toHaveLength(40)
    expect(
      prepareContentTagReviewLabels([candidates[0]!, candidates[0]!], [candidates[0]!]),
    ).toEqual([{ key: "0", ...candidates[0]!, source: "generated" }])
  })

  it("单批同一错贴ID存在替代候选时按文章纠正，不把历史传闻整体改名", async () => {
    const { tags, entries, aiConfig, db } = setup(2)
    const names = ["星海公司接班传闻", "星海公司CEO辞任"]
    for (const [index, job] of tags.claim().entries())
      tags.finish(job, [{ id: null, name: names[index]! }])
    const known = tags.query(entries).map((item) => item.labels[0]!)
    const next = [
      { ...entry("confirmed"), title: "星海公司正式宣布CEO辞任", content: "董事会已任命新CEO。" },
      { ...entry("rumor"), title: "星海公司CEO可能离职", content: "尚未任命继任者。" },
    ]
    tags.enqueue(next)
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        if (++calls === 1) {
          expect(options.prompt).toContain('"examples":')
          expect(options.prompt).toContain("候选examples是已有文章的语境证据")
          return response<T>(output(2, known[0]!.name, known[0]!.id))
        }
        const rows = reviewRows(options.prompt)
        expect(rows).toHaveLength(4)
        expect(rows.filter((label) => label.source === "generated")).toHaveLength(2)
        expect(options.prompt).toContain("董事会已任命新CEO。")
        expect(options.prompt).toContain("不能把旧传闻标签整体改名为正式事件")
        return response<T>({
          labels: rows.map((label) => ({
            key: label.key,
            ...(label.context?.title.includes("正式宣布")
              ? known[1]!
              : { id: label.id, name: label.name }),
          })),
        })
      },
    })
    expect(calls).toBe(2)
    expect(tags.query(next).map((item) => item.labels[0]!.id)).toEqual([known[1]!.id, known[0]!.id])
    expect(tags.query(entries).map((item) => item.labels[0])).toEqual(known)
    expect(
      db.prepare("SELECT name FROM content_tag_labels WHERE id=?").get(known[0]!.id)?.name,
    ).toBe(names[0])
  })

  it("错误复用可纠正成新事件标签，不被旧ID锚点强制退回传闻", async () => {
    const { tags, entries, aiConfig } = setup(2)
    for (const [index, job] of tags.claim().entries())
      tags.finish(job, [{ id: null, name: index ? "星海公司管理层" : "星海公司接班传闻" }])
    const known = tags.query(entries)[0]!.labels[0]!
    const next = [{ ...entry("confirmed"), title: "星海公司CEO正式辞任" }]
    tags.enqueue(next)
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        if (++calls === 1) return response<T>(output(1, known.name, known.id))
        return response<T>({
          labels: reviewRows(options.prompt).map((label) => ({
            key: label.key,
            ...(label.source === "existing"
              ? { id: label.id, name: label.name }
              : { id: null, name: "星海公司CEO辞任" }),
          })),
        })
      },
    })
    expect(calls).toBe(2)
    expect(tags.query(next)[0]!.labels[0]!.name).toBe("星海公司CEO辞任")
    expect(tags.query(next)[0]!.labels[0]!.id).not.toBe(known.id)
    expect(tags.query(entries)[0]!.labels[0]).toEqual(known)
  })

  it("整波只有同一规范名称或同一已知ID时无需追加审阅", async () => {
    const { tags, aiConfig, db } = setup(16)
    let calls = 0
    const options = {
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>() => response<T>(output(8, ++calls % 2 ? "奥特曼访谈" : "奥特曼 访谈")),
    }
    await expect(runContentTagWorker(options)).resolves.toEqual({ processed: 16, failed: 0 })
    expect(calls).toBe(2)
    const known = tags.query([entry("00")])[0]!.labels[0]!
    tags.enqueue(Array.from({ length: 16 }, (_, index) => entry(`known-${index}`)))
    await runContentTagWorker({
      ...options,
      execute: async <T>() => {
        calls++
        return response<T>(output(8, known.name, known.id))
      },
    })
    expect(calls).toBe(4)
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM content_tag_runs WHERE status LIKE 'reconciliation_%'")
        .get()?.n,
    ).toBe(0)
  })

  it("仅一批成功时不追加审阅；生成失败保持失败且不自动重试", async () => {
    const { tags, entries, db, aiConfig } = setup(16)
    let calls = 0
    const execute = async <T>() => {
      if (++calls === 1) throw new Error("generation_unknown")
      return response<T>(output(8, "奥特曼访谈"))
    }
    const options = {
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    }
    await expect(runContentTagWorker(options)).resolves.toEqual({ processed: 8, failed: 8 })
    expect(calls).toBe(2)
    expect(tags.query(entries).filter((item) => item.status === "failed")).toHaveLength(8)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_runs").get()?.n).toBe(2)
    await expect(runContentTagWorker(options)).resolves.toBeNull()
    expect(calls).toBe(2)
  })

  it("未知审阅ID不能替换已付费输出，审阅调用用量仍准确记录", async () => {
    const { tags, entries, db, aiConfig } = setup(16)
    let calls = 0
    const execute = async <T>() => {
      const index = calls++
      return response<T>(
        index < 2
          ? output(8, index ? "奥特曼采访" : "奥特曼访谈")
          : {
              labels: [
                { key: "0", id: "unknown", name: "错误合并" },
                { key: "1", id: null, name: "错误合并" },
              ],
            },
      )
    }
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute,
    })
    expect(
      new Set(tags.query(entries).flatMap((item) => item.labels.map((label) => label.name))),
    ).toEqual(new Set(["奥特曼访谈", "奥特曼采访"]))
    const review = db
      .prepare("SELECT status,item_count,usage FROM content_tag_runs ORDER BY rowid DESC LIMIT 1")
      .get()!
    expect(review.status).toBe("reconciliation_failed")
    expect(review.item_count).toBe(16)
    expect(JSON.parse(String(review.usage))).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      cachedInputTokens: 0,
    })
  })

  it("只返回本轮标签即可完成校准，历史候选无需逐条回显", async () => {
    const { tags, aiConfig, db } = setup(1)
    tags.finish(tags.claim()[0]!, [{ id: null, name: "奥特曼访谈" }])
    const next = [entry("fresh-a"), entry("fresh-b")]
    tags.enqueue(next)
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        if (++calls === 1) return response<T>(output(2, "奥特曼采访"))
        const rows = reviewRows(options.prompt)
        expect(rows.some(({ source }) => source === "existing")).toBe(true)
        return response<T>({
          labels: rows
            .filter(({ source }) => source === "generated")
            .map(({ key }) => ({ key, id: null, name: "奥特曼访谈" })),
        })
      },
    })
    expect(calls).toBe(2)
    const known = tags.query([entry("00")])[0]!.labels[0]
    expect(tags.query(next).map((item) => item.labels[0])).toEqual([known, known])
    expect(
      db.prepare("SELECT status FROM content_tag_runs ORDER BY rowid DESC LIMIT 1").get()?.status,
    ).toBe("reconciliation_completed")
  })

  it("领取相同原文的其他来源不会跨批重复计费", () => {
    const { tags, entries } = setup(9)
    tags.enqueue(entries.map((item) => ({ ...item, sourceKey: "list/same" })))
    const first = tags.claim()
    const second = tags.claim()
    expect(first).toHaveLength(8)
    expect(second).toHaveLength(1)
    expect(new Set([...first, ...second].map((job) => job.identity)).size).toBe(9)
    expect(tags.claim()).toHaveLength(0)
  })

  it("整波发布保留账号、正文版本和尝试保护，事务失败回滚所有标签及索引", () => {
    const { tags, entries, db, changeOwner } = setup(3)
    const jobs = tags.claim()
    const results = jobs.map((job) => ({ job, labels: [{ id: null, name: "奥特曼访谈" }] }))
    const original = tags.finish.bind(tags)
    const finish = vi
      .spyOn(tags, "finish")
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => {
        throw new Error("write_failed")
      })
    expect(() => tags.finishWave(results)).toThrow("write_failed")
    expect(tags.query(entries).every((item) => item.status === "running")).toBe(true)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_members").get()?.n).toBe(0)
    finish.mockRestore()
    tags.enqueue([{ ...entries[0]!, title: "正文已变" }])
    db.prepare("UPDATE content_tag_items SET attempt='new-attempt' WHERE item_id=?").run(
      entries[1]!.id,
    )
    tags.finishWave(results)
    expect(tags.query(entries).map((item) => item.status)).toEqual(["pending", "running", "ready"])
    changeOwner()
    tags.finishWave(results)
    expect(tags.query(entries).every((item) => item.status === "missing")).toBe(true)
  })
})

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { join } from "pathe"
import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { ArticleRecordSink } from "./article-record-capture"
import type { ArticleRecordWrite } from "./article-records-journal"
import type { CodexJsonOptions } from "./codex"
import { CodexRunError, runCodexJson } from "./codex"
import { ContentModelDeferred } from "./content-model-backoff"
import type {
  ContentRoundupCandidate,
  ContentRoundupClassification,
} from "./content-roundup-classification"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"
import type { ContentTagReviewLabel } from "./content-tags-worker"
import {
  contentTagReconciliationPrompt,
  contentTagsPrompt,
  prepareContentTagReviewLabels,
  runContentTagWorker,
} from "./content-tags-worker"
import { startLegacyWorker } from "./legacy-worker-lane"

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
const setup = (count: number, audit?: ArticleRecordSink) => {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner = "owner"
  const tags = new ContentTagStore(db, () => owner, undefined, undefined, undefined, audit)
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
// 这些原有用例只检验窄标签。模型仍按完整协议返回本篇的汇总分类。
const noRoundup = { topic: null, section: null, people: [], organizations: [] }
const output = (count: number, name: string, id: string | null = null) => ({
  items: Array.from({ length: count }, (_, index) => ({
    key: String(index),
    labels: [{ id, name }],
    roundup: noRoundup,
  })),
})
// 从真实提示取审阅行，覆盖语境行和独立历史锚点的完整返回协议。
const promptRows = <T>(prompt: string, field: string): T[] =>
  JSON.parse(prompt.split(`\n${field}：`)[1]!.split("\n")[0]!)
const reviewRows = (prompt: string) => promptRows<ContentTagReviewLabel>(prompt, "待审标签")
const proposalRows = (prompt: string) =>
  promptRows<{ key: string; roundup: ContentRoundupClassification }>(prompt, "待审汇总")
const inputRows = (prompt: string) => promptRows<{ key: string; title: string }>(prompt, "文章")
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
  it("已经判明无具体事件的两批原文只用首次分析，范围内的不同细标签不触发全文校准", async () => {
    const { tags, aiConfig } = setup(12)
    let calls = 0
    const execute = async <T>(opts: CodexJsonOptions<T>) => {
      calls++
      const rows = inputRows(opts.prompt)
      return response<T>({
        items: rows.map((row, index) => ({
          key: row.key,
          labels: [{ id: null, name: index % 2 ? "吉他换弦" : "盆栽护理" }],
          roundup: { ...noRoundup, needsEvidence: false, event: null, reading: null },
        })),
      })
    }
    const report = await runContentTagWorker({
      tags,
      aiConfig,
      execute,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
    })
    expect(report).toMatchObject({ processed: 12, failed: 0 })
    expect(calls).toBe(2)
  })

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
    const records: ArticleRecordWrite[] = []
    const { tags, entries, aiConfig } = setup(1, (_owner, record) => records.push(record))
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
        options.surfaceReceipt?.({
          requestId: `fixture-${calls + 1}`,
          rawResponse: "本地模拟回执",
          startedAt: Date.now(),
          durationMs: 1,
          usage: null,
        })
        // 初次返回两个相同的细名；校准需要分别处理两个位置，并保留原历史锚点。
        if (++calls === 1) {
          const fine = { id: null, name: old.name }
          return response<T>({
            items: ["0", "1"].map((key) => ({ key, labels: [fine, fine], roundup: noRoundup })),
          })
        }
        const rows = reviewRows(options.prompt).filter(({ source }) => source === "generated")
        expect(rows.map(({ role }) => role)).toEqual(["primary", "detail", "primary", "detail"])
        return response<T>({
          roundupChanges: [],
          labels: rows.map(({ key, role, context }) => ({
            key,
            ...(role === "detail" && context?.title.includes("报告") ? detail : topic),
          })),
        })
      },
    })
    // 第一篇两个位置被归一，第二篇保留独立报告；历史金额快讯仍指向原来的 ID。
    expect(calls).toBe(2)
    const callsRecorded = records.filter((record) => record.callId)
    expect(callsRecorded.map(({ stage }) => stage)).toEqual(["tags", "calibration"])
    for (const batch of callsRecorded) {
      expect(batch.rawResponse).toBe("本地模拟回执")
      expect(batch.refs.map((ref) => ref.id).sort()).toEqual(["flow-a", "flow-b"])
      expect(batch.refs.every((ref) => ref.materialFingerprint)).toBe(true)
    }
    expect(records.some((record) => record.stage === "event" && record.status === "pending")).toBe(
      true,
    )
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
      roundupChanges: [],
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
            roundup: noRoundup,
            labels: [known[index], known[index + 2]],
          })),
        })
      expect(options.prompt).toContain("具体产品版本、不同事件")
      return response<T>({
        roundupChanges: [],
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
        roundupChanges: [],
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
            roundup: noRoundup,
            labels: generated.slice(index * 2, index * 2 + 2),
          })),
        })
      expect(options.prompt).toContain('"source":"existing"')
      expect(options.prompt).toContain("两者必须一起比较、一起分组")
      expect(options.prompt).toContain("持仓/投资敞口")
      expect(options.prompt).toContain("必要版本、不同事实事件仍须分开")
      return response<T>({
        roundupChanges: [],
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
          roundupChanges: [],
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
          roundupChanges: [],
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

  it("只恢复明确未启动的旧未读；正常队列先取，满载时第五组留给到期补领", async () => {
    const { tags, aiConfig, db } = setup(0)
    const clock = vi.spyOn(Date, "now")
    const start = Date.parse("2026-12-06T10:00:00Z")
    clock.mockReturnValue(start)
    const recovery = { ...entry("safe-recovery"), title: "安全恢复样本" }
    const legacy = entry("legacy")
    tags.enqueue([recovery, legacy], start)
    for (const job of tags.claim(start))
      tags.finish(job, null, undefined, job.entry.id === recovery.id)
    const unread = Array.from({ length: 40 }, (_, index) => entry(`fresh-${index}`))
    tags.enqueue(unread, start)
    clock.mockReturnValue(start + 5 * 60_000)
    const generate: string[][] = []
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      execute: async <T>({ prompt }: CodexJsonOptions<T>) => {
        if (prompt.includes("\n文章：")) {
          const rows = inputRows(prompt)
          generate.push(rows.map((row) => row.title))
          return response<T>(output(rows.length, "奥特曼访谈"))
        }
        throw new CodexRunError("INVALID_OUTPUT")
      },
    })
    expect(generate.map((batch) => batch.length)).toEqual([8, 8, 8, 8, 1])
    expect(generate.at(-1)).toEqual([recovery.title])
    expect(tags.query([legacy, recovery]).map((item) => item.status)).toEqual(["failed", "ready"])
    expect(tags.query(unread).filter((item) => item.status === "pending")).toHaveLength(8)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_safe_retries").get()?.n).toBe(0)
  })

  it.each([
    "TIMEOUT",
    "PROCESS_FAILED",
    "AUTHORIZATION",
    "RATE_LIMIT",
    "CONNECTION",
    "INVALID_OUTPUT",
    "SPAWN_FAILED",
  ] as const)("%s 不允许补领，不能用没有用量回执推断未执行", async (code) => {
    const { tags, aiConfig, entries, db } = setup(1)
    const report = await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      execute: async () => {
        throw new CodexRunError(code)
      },
    })
    expect(report).toEqual({ processed: 0, failed: 1 })
    expect(tags.query(entries)[0]?.status).toBe("failed")
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_safe_retries").get()?.n).toBe(0)
  })

  it("补领发送前读态变化时不运行模型，也不写回已读状态", async () => {
    const { tags, aiConfig, entries, db } = setup(1)
    const from = Date.now()
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      execute: async () => {
        throw new CodexRunError("SPAWN_RESOURCE_UNAVAILABLE")
      },
    })
    vi.spyOn(Date, "now").mockReturnValue(from + 6 * 60_000)
    vi.mocked(aiConfig.read).mockImplementation(async () => {
      tags.enqueue([{ ...entries[0]!, read: true }])
      return { provider: "codex", model: "test" }
    })
    const execute = vi.fn()
    const result = await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      execute,
    })
    expect(result).toEqual({ processed: 0, failed: 0, deferred: 1 })
    expect(execute).not.toHaveBeenCalled()
    expect(tags.query(entries)[0]?.status).toBe("failed")
    expect(db.prepare("SELECT read_state FROM content_tag_items").get()?.read_state).toBe(1)
  })

  it("校准超时仍发布已生成的标签，不创建补领任务", async () => {
    const { tags, aiConfig, db } = setup(0)
    tags.enqueue([entry("history")])
    tags.finish(tags.claim()[0]!, [{ id: null, name: "奥特曼谈算力投资" }])
    const doc = entry("current")
    tags.enqueue([doc])
    const timing = vi.fn<NonNullable<Parameters<typeof runContentTagWorker>[0]["reportTiming"]>>()
    const report = await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      reportTiming: timing,
      execute: async <T>({ prompt }: CodexJsonOptions<T>) => {
        if (prompt.includes("\n文章：")) return response<T>(output(1, "奥特曼访谈"))
        throw new CodexRunError("TIMEOUT")
      },
    })
    expect(report).toEqual({ processed: 1, failed: 0 })
    expect(tags.query([doc])[0]?.labels[0]?.name).toBe("奥特曼访谈")
    expect(timing.mock.calls[0]?.[0].calibration?.failureCode).toBe("TIMEOUT")
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_safe_retries").get()?.n).toBe(0)
  })

  it("旧线程同步执行 SQLite 时，校准仍按时结束并发布已生成标签", async () => {
    const { tags, aiConfig } = setup(0)
    tags.enqueue([entry("history")])
    tags.finish(tags.claim()[0]!, [{ id: null, name: "奥特曼谈算力投资" }])
    const doc = entry("current")
    tags.enqueue([doc])
    const dir = mkdtempSync(join(tmpdir(), "folo-calibration-isolation-"))
    const active = join(dir, "active")
    const stop = join(dir, "stop")
    const command = join(dir, "fake-codex")
    writeFileSync(command, "#!/bin/sh\nexec /bin/sleep 10\n", { mode: 0o700 })
    // 子线程在 SQLite 回调里模拟持续的同步工作，等待测试显式释放。
    const script = `
      import { existsSync, writeFileSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      import { serveLegacyWorker } from ${JSON.stringify(new URL("./legacy-worker-lane.ts", import.meta.url).href)};
      const db = new DatabaseSync(":memory:");
      db.function("blocked", () => {
        writeFileSync(${JSON.stringify(active)}, "1");
        const limit = performance.now() + 4000;
        while (!existsSync(${JSON.stringify(stop)}) && performance.now() < limit)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return 1;
      });
      await serveLegacyWorker({
        job: async () => {},
        processing: async () => { db.prepare("SELECT blocked()").get(); },
      });
      db.close();
    `
    const legacy = startLegacyWorker(new URL(`data:text/javascript,${encodeURIComponent(script)}`))
    const signal = new AbortController().signal
    let legacyFinished = false
    const blocked = legacy.run("processing", signal).then(() => {
      legacyFinished = true
    })
    try {
      await vi.waitFor(() => expect(existsSync(active)).toBe(true))
      const result = await runContentTagWorker({
        tags,
        aiConfig,
        runtimeDir: dir,
        signal,
        execute: async <T>(options: CodexJsonOptions<T>) => {
          if (options.prompt.includes("\n文章：")) return response<T>(output(1, "奥特曼访谈"))
          return runCodexJson({ ...options, command, timeoutMs: 80 })
        },
      })
      expect(result).toEqual({ processed: 1, failed: 0 })
      expect(tags.query([doc])[0]?.labels[0]?.name).toBe("奥特曼访谈")
      expect(legacyFinished).toBe(false)
    } finally {
      writeFileSync(stop, "1")
      try {
        await blocked
      } finally {
        await legacy.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it.each(["细标签ID", "汇总文章key"])("未知%s时保留已付费输出和审阅用量", async (invalid) => {
    const { tags, entries, db, aiConfig } = setup(16)
    let calls = 0
    const execute = async <T>() => {
      const index = calls++
      return response<T>(
        index < 2
          ? output(8, index ? "奥特曼采访" : "奥特曼访谈")
          : {
              roundupChanges:
                invalid === "汇总文章key"
                  ? [{ key: "article:99", topic: "错误主题", section: null }]
                  : [],
              labels: [
                { key: "0", id: invalid === "细标签ID" ? "unknown" : null, name: "错误合并" },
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
          roundupChanges: [],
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

  it("单批冷启动审阅共享机构的不同主题，将直接反应归入事件而保留另一项交易", async () => {
    const { tags, aiConfig } = setup(0)
    const halt = "北湾航空停航"
    const reaction = "北湾航空客服咨询激增"
    const transaction = "北湾航空购置客机"
    const inputs = [
      { title: halt, description: "北湾航空今天正式发布停航通知。" },
      { title: reaction, description: "旅客收到通知后集中询问退票安排。" },
      {
        title: transaction,
        description: "北湾航空披露上月签约的客机采购合同。",
        // 导语和正文主旨不同，生成和校准都要在原有长度预算中读到后文。
        content: `开头回顾停航。${"甲".repeat(1100)}正文讨论新航线。${"乙".repeat(1100)}结尾给出购机合同。`,
      },
    ].map((item, index) => ({ ...entry(String(index)), ...item }))
    tags.enqueue(inputs)
    const publish = vi.spyOn(tags, "finishWave")
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        calls++
        if (!options.prompt.includes("待审汇总：")) {
          const article = promptRows<{ title: string; content: string }>(
            options.prompt,
            "文章",
          ).find((row) => row.title === transaction)!
          expect(article.content.length).toBeLessThanOrEqual(1200)
          expect(article.content).toContain("正文讨论新航线")
          expect(article.content).toContain("结尾给出购机合同")
          return response<T>({
            items: inputRows(options.prompt).map(({ key, title }) => ({
              key,
              labels: [{ id: null, name: title }],
              roundup: { topic: title, section: null, people: [], organizations: ["北湾航空"] },
            })),
          })
        }
        expect(promptRows(options.prompt, "历史汇总候选")).toHaveLength(0)
        const context = reviewRows(options.prompt).find(
          (row) => row.context?.title === transaction,
        )!.context!
        expect(context.content.length).toBeLessThanOrEqual(900)
        expect(context.content).toContain("正文讨论新航线")
        expect(context.content).toContain("结尾给出购机合同")
        const proposal = proposalRows(options.prompt).find(
          ({ roundup }) => roundup.topic === reaction,
        )!
        return response<T>({
          labels: reviewRows(options.prompt).map(({ key, id, name }) => ({ key, id, name })),
          roundupChanges: [{ key: proposal.key, topic: halt, section: "旅客反应" }],
        })
      },
    })
    expect(calls).toBe(2)
    expect(
      publish.mock.calls[0]![0].map(({ roundup }) => [roundup?.topic, roundup?.section]),
    ).toEqual([
      [halt, null],
      [halt, "旅客反应"],
      [transaction, null],
    ])
  })

  it("复用已有主题时可以新增小标题，单一新角度不额外调用审阅", async () => {
    const { tags, aiConfig } = setup(0)
    const seed = { ...entry("seed"), title: "北湾航空停航公告" }
    tags.enqueue([seed])
    const known = {
      topic: "北湾航空停航",
      section: "官方通报",
      people: [],
      organizations: ["北湾航空"],
    }
    tags.finish(tags.claim()[0]!, [{ id: null, name: known.topic }], known)
    const [label] = tags.query([seed])[0]!.labels
    tags.enqueue([
      { ...seed, id: "next", url: "https://example.com/next", title: "北湾航空停航退款安排" },
    ])
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        calls++
        expect(promptRows<ContentRoundupCandidate>(options.prompt, "历史汇总候选")[0]?.topic).toBe(
          known.topic,
        )
        return response<T>({
          items: [{ key: "0", labels: [label], roundup: { ...known, section: "退款安排" } }],
        })
      },
    })
    expect(calls).toBe(1)
  })

  it("两批共用一个细标签时仍逐篇统一事件命名，保留每篇的小标题和实体", async () => {
    const { tags, aiConfig, db } = setup(0)
    const entries = Array.from({ length: 9 }, (_, index) => ({
      ...entry(`recall-${index}`),
      title: index === 8 ? "远山电池召回后经销商停售" : `远山电池通报第${index + 1}批受影响车辆`,
      description: index === 8 ? "海港车行负责人林青说明，本次召回后门店暂停售车。" : "",
    }))
    tags.enqueue(entries)
    const publish = vi.spyOn(tags, "finishWave")
    let calls = 0
    const run = () =>
      runContentTagWorker({
        tags,
        aiConfig,
        runtimeDir: "/tmp/wave",
        signal: new AbortController().signal,
        execute: async <T>(options: CodexJsonOptions<T>) => {
          calls++
          if (options.prompt.includes("待审汇总：")) {
            const proposals = proposalRows(options.prompt)
            expect(proposals).toHaveLength(9)
            const followup = proposals.find(({ roundup }) => roundup.section === "渠道停售")!
            const result = {
              labels: reviewRows(options.prompt).map(({ key, id, name }) => ({ key, id, name })),
              roundupChanges: [{ key: followup.key, topic: "远山电池召回", section: "渠道停售" }],
            }
            expect(options.validate(result)).toBe(true)
            return response<T>(result)
          }
          const inputs = inputRows(options.prompt)
          const result = {
            items: inputs.map(({ key, title }) => ({
              key,
              labels: [{ id: null, name: "远山电池召回批次" }],
              roundup: title.includes("停售")
                ? {
                    topic: "远山电池回收事件",
                    section: "渠道停售",
                    people: ["林青"],
                    organizations: ["远山电池", "海港车行"],
                  }
                : {
                    topic: "远山电池召回",
                    section: "厂方通报",
                    people: [],
                    organizations: ["远山电池"],
                  },
            })),
          }
          expect(options.validate(result)).toBe(true)
          return response<T>(result)
        },
      })
    await expect(run()).resolves.toEqual({ processed: 9, failed: 0 })
    expect(calls).toBe(3)
    expect(publish).toHaveBeenCalledTimes(1)
    const results = publish.mock.calls[0]![0]
    const dealer = results.find(({ job }) => job.entry.id === "recall-8")!
    expect(dealer.roundup).toEqual({
      topic: "远山电池召回",
      section: "渠道停售",
      people: ["林青"],
      organizations: ["远山电池", "海港车行"],
    })
    expect(results.filter(({ roundup }) => roundup?.section === "厂方通报")).toHaveLength(8)
    expect(tags.query([entries[8]!])[0]!.labels.map(({ name }) => name)).toEqual([
      "远山电池召回批次",
      "林青",
      "远山电池",
      "海港车行",
    ])
    expect(
      db.prepare("SELECT COUNT(DISTINCT label_id) AS n FROM content_tag_members").get()?.n,
    ).toBe(1)
    await expect(run()).resolves.toBeNull()
    expect(calls).toBe(3)
  })

  it("后续波次可从跨订阅历史显式复用同一次公开听证，综合简报保留实体且不加入主题", async () => {
    const { tags, aiConfig } = setup(0)
    const seed = {
      ...entry("hearing"),
      title: "海港阶梯水价听证会",
      description: "海港供水提出阶梯水价",
      sourceKey: "feed/city",
    }
    const hearingProof = {
      subject: "海港供水",
      action: "举行听证会",
      anchor: "海港供水举行听证会讨论阶梯水价。",
      recurring: false,
      occurrence: null,
    }
    tags.prefetchUnread([{ ...seed, content: hearingProof.anchor }])
    tags.finishWave([
      {
        job: tags.claim()[0]!,
        labels: [{ id: null, name: "海港水价听证" }],
        roundup: {
          topic: "海港阶梯水价听证会",
          section: "定价机制",
          event: hearingProof,
          people: [],
          organizations: ["海港供水"],
        },
      },
    ])
    const entries = [
      {
        ...entry("report"),
        title: "研究报告分析海港阶梯水价",
        description: "海港供水研究报告解释收费分档",
      },
      {
        ...entry("digest"),
        title: "本周简报：海港供水、展览及新书预告",
        description: "三则独立消息",
      },
      {
        ...entry("exhibit"),
        title: "海港供水举办城市摄影展",
        description: "该企业策划馆藏摄影作品展",
      },
    ]
    tags.prefetchUnread(
      entries.map((item) => ({
        ...item,
        content:
          item.id === "report" ? `${hearingProof.anchor}报道随后列出各档费率。` : item.description,
      })),
    )
    const publish = vi.spyOn(tags, "finishWave")
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/wave",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) => {
        calls++
        const known = promptRows<ContentRoundupCandidate>(options.prompt, "历史汇总候选")
        expect(known).toEqual([
          {
            id: expect.any(String),
            occurrence: null,
            topic: "海港阶梯水价听证会",
            sections: ["定价机制"],
            examples: [expect.objectContaining({ title: seed.title })],
          },
        ])
        if (options.prompt.includes("待审汇总：")) {
          const proposals = proposalRows(options.prompt)
          const report = proposals.find(({ roundup }) => roundup.topic === "海港供水收费分档")!
          return response<T>({
            labels: reviewRows(options.prompt)
              .filter(({ source }) => source === "generated")
              .map(({ key, id, name }) => ({ key, id, name })),
            roundupChanges: [
              {
                key: report.key,
                topic: known[0]!.topic,
                section: known[0]!.sections[0],
                event: { ...hearingProof, sameEvent: known[0]!.id },
              },
            ],
          })
        }
        const inputs = inputRows(options.prompt)
        return response<T>({
          items: inputs.map(({ key, title }) => ({
            key,
            labels: [{ id: null, name: title }],
            roundup: {
              ...(title.includes("简报")
                ? { topic: null, section: null }
                : title.includes("摄影展")
                  ? { topic: "海港城市摄影展", section: "展览预告" }
                  : { topic: "海港供水收费分档", section: "研究解读" }),
              people: [],
              organizations: ["海港供水"],
            },
          })),
        })
      },
    })
    expect(calls).toBe(2)
    const result = new Map(
      publish.mock.calls[0]![0].map(({ job, roundup }) => [job.entry.id, roundup]),
    )
    expect(result.get("report")).toMatchObject({
      event: { sameEvent: expect.any(String) },
      topic: "海港阶梯水价听证会",
      section: "定价机制",
      people: [],
      organizations: ["海港供水"],
    })
    expect(result.get("digest")).toEqual({
      topic: null,
      section: null,
      people: [],
      organizations: ["海港供水"],
    })
    expect(result.get("exhibit")?.topic).toBe("海港城市摄影展")
    expect(tags.query(entries).every(({ status }) => status === "ready")).toBe(true)
  })

  it("同名不粘组，只有指向本批已核实原文的回应入同一事件，预览、跨期和失效引用待判", async () => {
    const { tags, aiConfig, db } = setup(0)
    const title = "金融机构消息"
    const facts = [
      ["甲银行发布新公告，12月3日开放申购。", "甲银行", "开放申购", null],
      ["乙银行发布新公告，12月3日暂停赎回。", "乙银行", "暂停赎回", null],
      ["甲银行回应开放申购的具体时间是10点。", "甲银行", "开放申购", "article:0"],
      ["丙银行回应开放申购的安排尚待核实。", "丙银行", "开放申购", "article:99"],
      ["甲银行公布2026年12月3日的净流入。", "甲银行", "净流入", null],
      ["甲银行公布2026年12月4日的净流入。", "甲银行", "净流入", "article:4"],
      ["甲银行回应开放申购的预览片段。", "甲银行", "开放申购", "article:0"],
    ] as const
    const items = facts.map(([body], index) => ({
      ...entry(String(index)),
      title,
      description: body,
      content: index === 6 ? null : body,
    }))
    tags.prefetchUnread(items)
    let calls = 0
    await runContentTagWorker({
      tags,
      aiConfig,
      signal: new AbortController().signal,
      runtimeDir: "/tmp/unused-event-proof",
      execute: async <T>(opts: CodexJsonOptions<T>) => {
        calls++
        const original = promptRows<{ key: string; eventKey: string; material: string }>(
          opts.prompt,
          "文章",
        )
        expect(original[6]?.material).toBe("preview")
        return response<T>({
          items: original.map(({ key }, i) => {
            const [anchor, subject, action, sameEvent] = facts[i]!
            const recurring = i === 4 || i === 5
            return {
              key,
              labels: [{ id: null, name: "银行公告" }],
              roundup: {
                topic: recurring ? "甲银行净流入" : title,
                section: null,
                people: [],
                organizations: [],
                event: {
                  anchor,
                  subject,
                  action,
                  sameEvent,
                  recurring,
                  occurrence: recurring ? anchor.match(/2026年12月[34]日/u)![0] : null,
                },
              },
            }
          }),
        })
      },
    })
    expect(calls).toBe(1)
    const profiles = db
      .prepare(
        `SELECT t.item_id,p.topic_id,p.event_state FROM content_tag_items t
      JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint) ORDER BY item_id`,
      )
      .all()
    expect(profiles.map((r) => r.event_state)).toEqual([
      "event",
      "event",
      "event",
      "pending",
      "event",
      "pending",
      "pending",
    ])
    expect(profiles[0]!.topic_id).toBe(profiles[2]!.topic_id)
    expect(profiles[0]!.topic_id).not.toBe(profiles[1]!.topic_id)
    expect(tags.query(items).map((row) => row.roundupState)).toEqual(
      profiles.map((r) => r.event_state),
    )
    expect(tags.claim()).toEqual([])
  })

  it("双向引用只有在双方独立证明同一动作和细节时才能恢复整个组", async () => {
    const { tags, aiConfig, db } = setup(0)
    const cases = [
      ["甲公司召回产品，涉及版本v2.1。", "召回产品", 1],
      ["在版本v2.1中，甲公司召回产品。", "召回产品", 0],
      ["甲公司说明召回产品的退费办法。", "召回产品", 0],
      ["甲公司暂停交易，涉及100万元。", "暂停交易", 4],
      ["甲公司恢复交易，涉及100万元。", "恢复交易", 3],
      ["甲公司召回旧款，更换费50万元。", "召回旧款", 5],
      ["甲公司召回新款，更换费50万元。", "召回新款", 99],
    ] as const
    tags.prefetchUnread(cases.map(([content], i) => ({ ...entry(String(i)), content })))
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/tmp/unused-reciprocal",
      signal: new AbortController().signal,
      execute: async <T>(options: CodexJsonOptions<T>) =>
        response<T>({
          items: inputRows(options.prompt).map(({ key }, i) => {
            const [anchor, action, to] = cases[i]!
            return {
              key,
              labels: [{ id: null, name: "甲公司公告" }],
              roundup: {
                topic: "甲公司业务公告",
                section: null,
                people: [],
                organizations: ["甲公司"],
                event: {
                  anchor,
                  subject: "甲公司",
                  action,
                  sameEvent: `article:${to}`,
                  recurring: false,
                  occurrence: null,
                },
              },
            }
          }),
        }),
    })
    const rows = db
      .prepare(
        `SELECT p.topic_id,p.event_state FROM content_tag_items i
      JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint) ORDER BY i.item_id`,
      )
      .all()
    expect(rows.map((r) => r.event_state)).toEqual([
      "event",
      "event",
      "event",
      "pending",
      "pending",
      "pending",
      "pending",
    ])
    expect(new Set(rows.slice(0, 3).map((r) => r.topic_id)).size).toBe(1)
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

  it("同链接镜像只关联实际标签复用，本批仅原件有模型回执", async () => {
    const records: ArticleRecordWrite[] = []
    const { tags, entries, aiConfig } = setup(1, (_owner, row) => records.push(row))
    const original = entries[0]!
    const mirror = { ...original, sourceKey: "list/test", id: "mirror" }
    tags.enqueue([mirror])
    await runContentTagWorker({
      tags,
      aiConfig,
      runtimeDir: "/unused",
      signal: new AbortController().signal,
      execute: async <T>(request: CodexJsonOptions<T>) => {
        request.surfaceReceipt?.({
          requestId: "fake",
          startedAt: Date.now(),
          durationMs: 1,
          usage: null,
          rawResponse: "fixture",
        })
        return response<T>(output(1, "缓存标签"))
      },
    })
    const call = records.find((record) => record.callId)
    expect(call?.refs).toHaveLength(1)
    const inherited = records.find((record) => record.action === "复用同一原文版本的标签")
    expect(inherited?.refs).toHaveLength(1)
    expect(inherited?.refs[0]!.id).not.toBe(call!.refs[0]!.id)
    expect(inherited?.rawResponse).toBeUndefined()
    const late = { ...original, id: "later" }
    tags.enqueue([late])
    expect(records.at(-1)).toMatchObject({
      action: "复用同一原文版本的已存标签",
      refs: [{ id: "later" }],
    })
    expect(tags.claim()).toEqual([])
  })

  it("整波发布保留账号、正文版本和尝试保护，事务失败回滚所有标签及索引", () => {
    const records: ArticleRecordWrite[] = []
    const { tags, entries, db, changeOwner } = setup(3, (_owner, record) => records.push(record))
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
    expect(records).toEqual([])
    expect(tags.query(entries).every((item) => item.status === "running")).toBe(true)
    expect(db.prepare("SELECT COUNT(*) AS n FROM content_tag_members").get()?.n).toBe(0)
    finish.mockRestore()
    tags.enqueue([{ ...entries[0]!, title: "正文已变" }])
    db.prepare("UPDATE content_tag_items SET attempt='new-attempt' WHERE item_id=?").run(
      entries[1]!.id,
    )
    tags.finishWave(results)
    expect(tags.query(entries).map((item) => item.status)).toEqual(["pending", "running", "ready"])
    expect(records.map(({ status }) => status).sort()).toEqual(["completed", "skipped", "skipped"])
    changeOwner()
    tags.finishWave(results)
    expect(tags.query(entries).every((item) => item.status === "missing")).toBe(true)
  })
})

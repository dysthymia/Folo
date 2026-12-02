import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { CodexJsonOptions } from "./codex"
import type { ContentDedupeItem } from "./content-dedupe"
import { ContentDedupeStore } from "./content-dedupe"
import type { ContentStoryFactOutput } from "./content-stories"
import {
  checkContentStoryFacts,
  contentStoryMaterials,
  contentStorySpans,
  ContentStoryStore,
  validateContentStoryOutput,
} from "./content-stories"
import { contentStoryPrompt, runContentStoryWorker } from "./content-stories-worker"
import { ContentStoryPublicationStore } from "./content-story-publications"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"
import type { FoloReader, SourceEntry } from "./folo"

const now = Date.parse("2026-11-12T07:00:00Z")
const connections: DatabaseSync[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const db of connections.splice(0)) db.close()
})
type FixtureEntry = ContentTagEntry & Pick<SourceEntry, "insertedAt">
const entry = (id: string, extra: Partial<FixtureEntry> = {}): FixtureEntry => ({
  id,
  sourceKey: "feed/news",
  title: `Tether持仓${id}`,
  url: `https://example.com/${id}`,
  publishedAt: "2026-11-12T06:00:00Z",
  read: false,
  description: "",
  ...extra,
})
const body = (id: string) => `这是${id}提供的完整且可核对原始事实，来源之间角度互补。`
function setup() {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  let owner = "owner"
  const tags = new ContentTagStore(db, () => owner)
  const dedupe = new ContentDedupeStore(db, () => owner)
  const stories = new ContentStoryStore(db, () => owner)
  const tag = (value: ContentTagEntry, label = "Tether美股持仓") => {
    tags.enqueue([value], now)
    const job = tags.claim(now)[0]
    if (job) tags.finish(job, [{ id: null, name: label }])
  }
  const settle = (material = true, getBody = body) => {
    dedupe.plan(now)
    for (const pair of dedupe.claim(now)) dedupe.finish(pair, null)
    if (material)
      for (const row of db.prepare("SELECT * FROM content_dedupe_items").all()) {
        const item: ContentDedupeItem = {
          seq: Number(row.seq),
          owner,
          version: String(row.version),
          entry: JSON.parse(String(row.payload)) as ContentTagEntry,
          material: null,
          materialStatus: String(row.material_status),
        }
        if (row.material_status === "missing")
          dedupe.saveMaterial(item, { ...item.entry, content: getBody(item.entry.id) })
      }
  }
  const ready = () => {
    stories.plan(dedupe, now)
    const claimed = stories.claim(dedupe, now)
    return claimed ? stories.prepare(claimed, dedupe, now) : null
  }
  return {
    db,
    tags,
    tag,
    dedupe,
    stories,
    settle,
    ready,
    changeOwner: (value: string) => {
      owner = value
    },
  }
}
const output = (ids = ["a", "b"]) => ({
  coherent: true,
  title: "Tether持仓与资金来源",
  coherence: "这些来源共同解释同一Tether持仓的规模与资金背景。",
  sentences: ids.map((id) => ({
    text: `${id}报道称相应持仓事实。`,
    citations: [{ itemId: id, spanId: "p0" }],
  })),
})

describe("独立标签综述", () => {
  it("跳过受阻队头，给久等主题和实际新入库主题各留一次领取机会", () => {
    const { db, tag, settle, dedupe, stories } = setup()
    for (let i = 0; i < 15; i++) {
      const publishedAt = new Date(now - (200 - i) * 86_400_000).toISOString()
      const insertedAt = i === 14 ? new Date(now - 600_000).toISOString() : publishedAt
      const title = String.fromCodePoint(0x4e00 + i).repeat(8)
      for (const suffix of ["a", "b"])
        tag(
          entry(`topic-${i}-${suffix}`, {
            title: `${title}${suffix}`,
            publishedAt,
            insertedAt,
          }),
          `议题${i}`,
        )
    }
    // 去重每轮有界，先让所有候选都具备可写的材料。
    for (let i = 0; i < 16; i++) settle()
    expect(stories.plan(dedupe, now, 32)).toBe(15)
    const block = db.prepare(
      "INSERT OR IGNORE INTO content_dedupe_queue VALUES('owner','feed/news',?,1)",
    )
    for (let i = 0; i < 9; i++) block.run(`topic-${i}-a`)
    db.prepare("UPDATE content_stories SET updated_at=? WHERE title='议题13'").run(
      now - 6 * 60 * 60 * 1000,
    )
    const chosen: string[] = []
    for (let i = 0; i < 5; i++) {
      const job = stories.claim(dedupe, now)!
      chosen.push(job.title)
      const prepared = stories.prepare(job, dedupe, now)!
      expect(stories.beginWrite(prepared)).toBe(true)
      expect(
        stories.finish(
          prepared,
          { coherent: false, title: "", coherence: "材料不互补", sentences: [] },
          now,
        ),
      ).toBe(true)
    }
    expect(chosen).toEqual(["议题9", "议题10", "议题13", "议题14", "议题11"])
  })

  it("补取材料后遇到暂时未落定的去重时归队，未提交模型不污染缓存", () => {
    const { db, tag, settle, dedupe, stories } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    stories.plan(dedupe, now)
    const job = stories.claim(dedupe, now + 1000)!
    db.exec("INSERT INTO content_dedupe_queue VALUES('owner','feed/news','a',1)")
    expect(stories.prepare(job, dedupe, now + 1000)).toBeNull()
    expect(stories.deferUnsent(job)).toBe(true)
    expect(
      db.prepare("SELECT status,updated_at FROM content_stories WHERE id=?").get(job.id),
    ).toEqual({ status: "pending", updated_at: now })
    expect(db.prepare("SELECT count(*) AS n FROM content_story_snapshots").get()?.n).toBe(0)
    expect(stories.claim(dedupe, now + 2000)).toBeNull()
    settle()
    stories.plan(dedupe, now + 3000)
    const next = stories.claim(dedupe, now + 4000)!
    expect(next.id).toBe(job.id)
    expect(stories.beginWrite(stories.prepare(next, dedupe, now + 4000)!)).toBe(true)
  })

  it("只校验实际引用的来源评估，未采用的候选可省略，伪造引文仍被拒绝", () => {
    const { tag, settle, ready, stories } = setup()
    for (const id of ["a", "b", "unrelated"]) tag(entry(id))
    settle()
    const job = ready()!
    expect(job.materials).toHaveLength(3)
    const facts = ["a", "b"].map((itemId) => ({
      fact: body(itemId),
      terms: [`这是${itemId}提供的完整`],
      citations: [{ itemId, spanId: "p0" }],
    }))
    const draft: ContentStoryFactOutput = {
      ...output(),
      facts,
      assessments: [
        { itemId: "a", coverage: "full" },
        { itemId: "b", coverage: "partial" },
      ],
      sentences: facts.map(({ fact, citations }) => ({ text: fact, citations })),
    }
    // 选中的来源仍须有自己的事实清单、正文引用和有效片段。
    expect(
      checkContentStoryFacts(
        { ...draft, assessments: draft.assessments.slice(0, 1) },
        job.materials,
      ),
    ).toBeNull()
    expect(
      checkContentStoryFacts(
        {
          ...draft,
          sentences: [{ ...draft.sentences[0]!, citations: [{ itemId: "a", spanId: "p999" }] }],
        },
        job.materials,
      ),
    ).toBeNull()
    expect(stories.finish(job, draft, now)).toBe(true)
    const digest = stories.digest(job.id)!
    expect(digest.sources.map(({ id }) => id).sort()).toEqual(["a", "b"])
    expect(digest.coveredSourceIds).toEqual(["a"])
  })

  it("资格包括历史未读及近48小时已读，排除过期已读、未来和未知读态", () => {
    const { tag, settle, ready } = setup()
    tag(entry("old-unread", { publishedAt: "2020-01-01T00:00:00Z" }))
    tag(entry("recent-read", { read: true }))
    tag(entry("old-read", { read: true, publishedAt: "2020-01-01T00:00:00Z" }))
    tag(entry("future", { publishedAt: "2027-01-01T00:00:00Z" }))
    tag(entry("unknown", { read: null }))
    settle()
    expect(
      ready()
        ?.materials.map(({ item }) => item.entry.id)
        .sort(),
    ).toEqual(["old-unread", "recent-read"])
  })

  it("标签和去重未落定前不生成；单篇不调用模型，脏队列消耗有界", async () => {
    const { db, tag, dedupe, stories, settle } = setup()
    tag(entry("a"))
    tag(entry("b"))
    expect(stories.plan(dedupe, now)).toBe(0)
    expect(stories.claim(dedupe, now)).toBeNull()
    dedupe.plan(now)
    expect(stories.plan(dedupe, now)).toBe(0)
    settle()
    expect(stories.plan(dedupe, now)).toBe(1)
    expect(db.prepare("SELECT * FROM content_story_dirty").all()).toHaveLength(0)
    const single = setup()
    single.tag(entry("single"))
    single.settle()
    vi.useFakeTimers().setSystemTime(now)
    const execute = vi.fn()
    expect(
      await runContentStoryWorker({
        store: { contentStories: single.stories, contentDedupe: single.dedupe },
        aiConfig: { read: vi.fn(), execution: vi.fn() } as never,
        reader: vi.fn(),
        runtimeDir: "/tmp/content-stories-test",
        signal: new AbortController().signal,
        execute,
      }),
    ).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it("按剩余名额并行生成不同主题，释放后领取下一组并沿用高推理档位", async () => {
    const { db, tag, dedupe, stories, settle } = setup()
    for (let group = 0; group < 6; group++) {
      tag(entry(`a-${group}`), `主题${group}发布`)
      tag(entry(`b-${group}`), `主题${group}发布`)
    }
    settle()
    settle()
    expect(stories.plan(dedupe, now)).toBe(6)
    vi.useFakeTimers().setSystemTime(now)
    const resume: Array<() => void> = []
    const execute = vi.fn(async (request: CodexJsonOptions<unknown>) => {
      expect(request.reasoningEffort).toBe("high")
      await new Promise<void>((resolve) => resume.push(resolve))
      return {
        result: {
          coherent: false,
          title: "",
          coherence: "文章暂无补充事实",
          sentences: [],
          facts: [],
          assessments: [],
        },
      }
    })
    const options = {
      store: { contentStories: stories, contentDedupe: dedupe },
      aiConfig: {
        read: vi
          .fn()
          .mockResolvedValue({ provider: "codex", model: "test", reasoningEffort: "high" }),
        execution: vi.fn().mockResolvedValue(undefined),
      } as unknown as AIConfigStore,
      reader: vi.fn(),
      runtimeDir: "/tmp/content-stories-test",
      signal: new AbortController().signal,
      plan: false as const,
      execute: execute as unknown as typeof import("./codex").runCodexJson,
    }
    // 标签和去重同时运行时剩三格，空出来后可再领取两组。
    const workers = Array.from({ length: 3 }, () =>
      runContentStoryWorker({ ...options, maxConcurrent: 3 }),
    )
    expect(await runContentStoryWorker({ ...options, maxConcurrent: 3 })).toBeNull()
    for (let index = 0; index < 2; index++)
      workers.push(runContentStoryWorker({ ...options, maxConcurrent: 5 }))
    expect(await runContentStoryWorker({ ...options, maxConcurrent: 5 })).toBeNull()
    await vi.waitFor(() => expect(resume).toHaveLength(5))
    const inProgress = db
      .prepare("SELECT label_id FROM content_stories WHERE status='running'")
      .all()
    expect(new Set(inProgress.map((row) => row.label_id)).size).toBe(5)
    resume.shift()!()
    expect(await workers[0]).toMatchObject({ processed: 1, modelCalls: 1 })
    workers.push(runContentStoryWorker({ ...options, maxConcurrent: 5 }))
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(6))
    for (const finish of resume) finish()
    expect((await Promise.all(workers)).every((result) => result?.processed === 1)).toBe(true)
  })

  it("成功修订稳定保存，重开、读态和跨来源重复文章不再付费", () => {
    const { tag, settle, ready, stories, tags, dedupe } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    expect(stories.finish(job, output(), now)).toBe(true)
    const digest = stories.digest(job.id)!
    expect(digest.revision).toBe(1)
    expect(digest.sources).toHaveLength(2)
    expect(digest.imagesVerified).toBe(false)
    expect(digest.sentences[0]!.citations[0]).toEqual({
      itemId: "a",
      title: "Tether持仓a",
      url: entry("a").url,
      quote: job.materials.find(({ item }) => item.entry.id === "a")!.spans[0]!.text,
    })
    expect(stories.digest(job.id)).toEqual(digest)
    tags.enqueue([entry("a", { read: true })], now)
    tag(entry("a", { sourceKey: "list/news" }))
    settle()
    stories.plan(dedupe, now)
    const claimed = stories.claim(dedupe, now)
    if (claimed) expect(stories.prepare(claimed, dedupe, now)).toBeNull()
    expect(stories.digest(job.id)).toEqual(digest)
    expect(stories.query([entry("a")])[0]?.story?.revision).toBe(1)
  })

  it("模型在途时本地候选继续推进，拒绝无效引文时记为失败", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(now)
    const { db, tag, dedupe, stories, settle } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    expect(stories.plan(dedupe, now, 32)).toBe(1)
    const aiConfig = new AIConfigStore("/tmp/unused-story-planning-test")
    vi.spyOn(aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
    vi.spyOn(aiConfig, "execution").mockResolvedValue(undefined)
    let writerStarted!: () => void
    let sendResponse!: () => void
    const started = new Promise<void>((resolve) => {
      writerStarted = resolve
    })
    const respond = new Promise<void>((resolve) => {
      sendResponse = resolve
    })
    const timing = vi.fn()
    const result = runContentStoryWorker({
      store: { contentStories: stories, contentDedupe: dedupe },
      aiConfig,
      reader: vi.fn(),
      runtimeDir: "/tmp/unused-story-planning-test",
      signal: new AbortController().signal,
      plan: false,
      reportTiming: timing,
      execute: async <T>() => {
        writerStarted()
        await respond
        return {
          result: output(["a", "unknown"]) as T,
          model: "test",
          durationMs: 1,
          usage: null,
          toolCalls: 0,
        }
      },
    })
    await started
    for (let i = 0; i < 33; i++) {
      const title = String.fromCodePoint(0x4e00 + i).repeat(12)
      tag(entry(`single-${i}`, { title }), `独立主题${i}`)
    }
    // 去重规划本身每轮最多接收 24 篇，先完成两轮再单独检验综述筛选额度。
    settle()
    settle()
    // 本轮最多筛选 32 个主题，其他候选留到下轮；单篇主题无需写作请求。
    expect(stories.plan(dedupe, now, 32)).toBe(0)
    expect(db.prepare("SELECT count(*) AS n FROM content_story_dirty").get()?.n).toBe(1)
    expect(
      db.prepare("SELECT count(*) AS n FROM content_stories WHERE status='no_story'").get()?.n,
    ).toBe(32)
    sendResponse()
    await expect(result).resolves.toEqual({ processed: 0, failed: 1, modelCalls: 1 })
    expect(timing).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "rejected",
        queuedAt: now,
        claimedAt: now,
        modelCalls: 1,
      }),
    )
    expect(db.prepare("SELECT count(*) AS n FROM content_story_revisions").get()?.n).toBe(0)
  })

  it("候选缩小时复用旧修订，新增或更改完整正文时才生成新修订", () => {
    const { tag, settle, ready, stories, tags, dedupe, db } = setup()
    for (const id of ["a", "b", "c"]) tag(entry(id))
    settle()
    const first = ready()!
    stories.finish(first, output(["a", "b", "c"]), now)
    tags.enqueue([entry("c", { read: true, publishedAt: "2020-01-01T00:00:00Z" })], now)
    settle()
    expect(ready()).toBeNull()
    expect(stories.digest(first.id)?.revision).toBe(1)
    expect(stories.query([entry("a")])[0]?.story?.sourceCount).toBe(3)
    const row = db.prepare("SELECT * FROM content_dedupe_items WHERE item_id='a'").get()!
    dedupe.saveMaterial(
      {
        seq: Number(row.seq),
        owner: "owner",
        version: String(row.version),
        entry: entry("a"),
        material: null,
        materialStatus: "ready",
      },
      { ...entry("a"), content: `${body("a")}持仓金额新增披露。` },
    )
    const next = ready()!
    expect(next).not.toBeNull()
    expect(stories.finish(next, output(), now)).toBe(true)
    expect(stories.digest(first.id)?.revision).toBe(2)
    expect(db.prepare("SELECT * FROM content_story_revisions").all()).toHaveLength(2)
  })

  it("模型执行期间近期未读改已读仍接收付费结果，资格丢失才拒绝", () => {
    const { tag, settle, ready, stories, tags, dedupe, db } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    tags.enqueue([entry("a", { read: true })], now)
    // 读态更新已经进入去重维护队列，但候选资格与正文均未改变。
    expect(db.prepare("SELECT * FROM content_dedupe_queue").all()).toHaveLength(1)
    expect(stories.finish(job, output(), now)).toBe(true)
    expect(stories.digest(job.id)?.revision).toBe(1)
    settle()
    expect(stories.plan(dedupe, now)).toBe(0)
    expect(stories.claim(dedupe, now)).toBeNull()

    const expired = setup()
    expired.tag(entry("a", { publishedAt: "2020-01-01T00:00:00Z" }))
    expired.tag(entry("b"))
    expired.settle()
    const old = expired.ready()!
    expired.tags.enqueue([entry("a", { publishedAt: "2020-01-01T00:00:00Z", read: true })], now)
    expect(expired.stories.finish(old, output(), now)).toBe(false)
    expect(expired.stories.digest(old.id)).toBeNull()
  })

  it("十二篇上限时读态分区切换不挤出已选来源", () => {
    const { tag, settle, ready, stories, tags, dedupe, db } = setup()
    const ids = Array.from({ length: 13 }, (_, i) => `source-${String(i).padStart(2, "0")}`)
    for (const id of ids) tag(entry(id))
    settle()
    db.prepare("UPDATE content_dedupe_pairs SET status='failed'").run()
    const job = ready()!
    expect(job.items).toHaveLength(12)
    tags.enqueue([entry(ids[0]!, { read: true })], now)
    expect(stories.finish(job, output(job.materials.map(({ item }) => item.entry.id)), now)).toBe(
      true,
    )
    settle()
    db.prepare("UPDATE content_dedupe_pairs SET status='failed'").run()
    stories.plan(dedupe, now)
    expect(stories.claim(dedupe, now)).toBeNull()
  })

  it("新修订失败后保留旧正文与来源数，并显示更新失败状态", () => {
    const { tag, settle, ready, stories } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const first = ready()!
    stories.finish(first, output(), now)
    tag(entry("c"))
    settle()
    const next = ready()!
    stories.finish(next, null, now)
    expect(stories.digest(first.id)?.revision).toBe(1)
    expect(stories.query([entry("a")])[0]?.story).toMatchObject({
      status: "ready",
      sourceCount: 2,
      revision: 1,
      updateStatus: "failed",
    })
    expect(ready()).toBeNull()
  })

  it("正文变化、来源集合变化或账号变化会拒绝迟到回复", () => {
    const state = setup()
    state.tag(entry("a"))
    state.tag(entry("b"))
    state.settle()
    const job = state.ready()!
    state.tag(entry("c"))
    state.settle()
    expect(state.stories.finish(job, output(), now)).toBe(false)
    expect(state.stories.digest(job.id)).toBeNull()
    const changed = state.ready()!
    state.changeOwner("other")
    expect(state.stories.finish(changed, output(["a", "b", "c"]), now)).toBe(false)
    expect(state.stories.query([entry("a")])[0]?.story).toBeNull()
  })

  it("无关事件、失败及未知结果不重复尝试同一快照", () => {
    const { tag, settle, ready, stories, dedupe, db } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    expect(
      stories.finish(
        job,
        {
          coherent: false,
          title: "",
          coherence: "机构和事件不同，仅共享宽泛主题。",
          sentences: [],
        },
        now,
      ),
    ).toBe(true)
    expect(stories.query([entry("a")])[0]?.story).toBeNull()
    const explanation = db
      .prepare("SELECT * FROM content_story_snapshot_details WHERE story_id=?")
      .get(job.id)!
    expect(explanation.reason_code).toBe("model_no_story")
    expect(explanation.reason).toBe("机构和事件不同，仅共享宽泛主题。")
    expect(explanation.source_count).toBe(2)
    db.prepare(
      "INSERT OR IGNORE INTO content_story_dirty SELECT owner_id,label_id,1 FROM content_stories",
    ).run()
    expect(stories.plan(dedupe, now)).toBe(0)
    expect(stories.claim(dedupe, now)).toBeNull()
    // 查询和零成本复用不能把模型的具体拒绝说明覆盖为笼统的缓存命中。
    expect(
      db.prepare("SELECT reason FROM content_story_snapshot_details WHERE story_id=?").get(job.id)
        ?.reason,
    ).toBe(explanation.reason)
    tag(entry("c"))
    settle()
    const failed = ready()!
    stories.finish(failed, null, now)
    db.prepare(
      "INSERT OR IGNORE INTO content_story_dirty SELECT owner_id,label_id,1 FROM content_stories",
    ).run()
    expect(ready()).toBeNull()
  })

  it("完整文字含未核验图片仍可生成带引用的综述，不因此把原文标为重复", () => {
    const state = setup()
    state.tag(entry("a"))
    state.tag(entry("b"))
    state.settle()
    for (const row of state.db.prepare("SELECT * FROM content_dedupe_items").all()) {
      const value = JSON.parse(String(row.payload)) as ContentTagEntry
      state.dedupe.saveMaterial(
        {
          seq: Number(row.seq),
          owner: "owner",
          version: String(row.version),
          entry: value,
          material: null,
          materialStatus: "ready",
        },
        {
          ...value,
          content: `<p>${body(value.id)}</p><img src="https://example.com/chart.png">`,
          imageCount: 1,
        },
      )
    }
    const job = state.ready()!
    expect(job.materials).toHaveLength(2)
    expect(state.stories.finish(job, output(), now)).toBe(true)
    expect(state.stories.digest(job.id)?.sources).toHaveLength(2)
    expect(state.stories.digest(job.id)?.imagesVerified).toBe(false)
    expect(state.dedupe.roles()).toEqual([])
  })

  it("实际合并角色排除，互补内容保持三篇来源且不隐藏原文", () => {
    const { tag, settle, stories, dedupe } = setup()
    for (const id of ["a", "b", "c"]) tag(entry(id))
    settle()
    const roles = {
      roles: () => [
        {
          engine: "content-tags" as const,
          itemId: "c",
          inputSeq: 3,
          kind: "merged" as const,
          reason: null,
          relatedEntryIds: ["a"],
          storyId: null,
          storyTitle: null,
        },
      ],
    }
    stories.plan(roles, now)
    expect(
      stories
        .claim(roles, now)
        ?.items.map(({ entry }) => entry.id)
        .sort(),
    ).toEqual(["a", "b"])
    expect(dedupe.roles()).toEqual([])
  })

  it("拒绝不存在或归属错误的引用，综述至少需要两篇有证据的来源", () => {
    const { tag, settle, ready } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    expect(validateContentStoryOutput(output(), job.materials)).not.toBeNull()
    const unknown = output()
    unknown.sentences[0]!.citations[0]!.itemId = "unknown"
    expect(validateContentStoryOutput(unknown, job.materials)).toBeNull()
    const invented = output()
    invented.sentences[0]!.citations[0]!.spanId = "p999"
    expect(validateContentStoryOutput(invented, job.materials)).toBeNull()
    const copied = {
      ...output(),
      sentences: output().sentences.map((sentence) => ({
        ...sentence,
        citations: sentence.citations.map((citation) => ({
          ...citation,
          quote: "跨文章抄写并添加的股份",
        })),
      })),
    }
    expect(validateContentStoryOutput(copied, job.materials)).toBeNull()
    const wrongSource = output()
    wrongSource.sentences[0]!.citations[0]!.spanId = "p1"
    expect(
      validateContentStoryOutput(wrongSource, [
        { ...job.materials[0]!, spans: [{ id: "p0", text: "来源甲" }] },
        {
          ...job.materials[1]!,
          spans: [
            { id: "p0", text: "来源乙" },
            { id: "p1", text: "仅属于另一来源" },
          ],
        },
      ]),
    ).toBeNull()
    expect(validateContentStoryOutput(output(["a", "a"]), job.materials)).toBeNull()
    expect(contentStoryPrompt(job)).toContain("不同发布事件")
    expect(contentStoryPrompt(job)).toContain("所有图片、视频、音频及附件均未核验")
  })

  it("十二篇候选可发布实际引用的两篇，覆盖范围不包含其余候选", () => {
    const { db, tag, settle, ready, stories } = setup()
    const publications = new ContentStoryPublicationStore(db, () => "owner")
    const ids = ["weekly", "monthly", ...Array.from({ length: 10 }, (_, i) => `extra-${i}`)]
    for (const id of ids) tag(entry(id))
    settle()
    db.prepare("UPDATE content_dedupe_pairs SET status='failed'").run()
    const job = ready()!
    expect(job.materials).toHaveLength(12)
    const response = output(["weekly", "monthly"])
    expect(stories.finish(job, response, now)).toBe(true)
    expect(
      stories
        .digest(job.id)
        ?.sources.map(({ id }) => id)
        .sort(),
    ).toEqual(["monthly", "weekly"])
    expect(
      publications
        .coverage()
        .map(({ itemId }) => itemId)
        .sort(),
    ).toEqual(["monthly", "weekly"])
    expect(stories.query([entry("weekly")])[0]?.story?.sourceCount).toBe(2)
    expect(ready()).toBeNull()
  })

  it("补写遗漏的 ETF 统计一次，引用部分原文内容不会隐藏原文", async () => {
    vi.useFakeTimers().setSystemTime(now)
    const { db, tag, settle, stories, dedupe } = setup()
    const publications = new ContentStoryPublicationStore(db, () => "owner")
    const amounts = [
      ["weekly", "11月23日至27日", "16.43亿美元"],
      ["streak", "连续8个交易日", "34.4亿美元"],
      ["monthly", "11月全月", "57.8亿美元"],
    ] as const
    const facts = amounts.map(([itemId, period, amount]) => ({
      fact: `ETF${period}净流出${amount}。`,
      terms: [period, amount],
      citations: [{ itemId, spanId: "p0" }],
    }))
    for (const [id] of amounts) tag(entry(id), "美国比特币现货ETF资金流出")
    settle(true, (id) => {
      const fact = facts.find(({ citations }) => citations[0]?.itemId === id)!.fact
      return id === "monthly" ? `${fact}原文还有监管变化的详细报道。` : fact
    })
    const draft: ContentStoryFactOutput = {
      ...output(),
      title: "美国比特币现货ETF流出",
      facts,
      assessments: amounts.map(([itemId]) => ({
        itemId,
        coverage: itemId === "monthly" ? "partial" : "full",
      })),
      sentences: [facts[0]!, facts[2]!].map(({ fact, citations }) => ({ text: fact, citations })),
    }
    const omitted = facts[1]!
    const aiConfig = new AIConfigStore("/tmp/unused-story-fact-test")
    vi.spyOn(aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
    let calls = 0
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      const result =
        ++calls === 1
          ? draft
          : { sentences: [{ text: omitted.fact, citations: omitted.citations }] }
      expect(options.validate(result)).toBe(true)
      if (calls === 2) {
        expect(options.prompt).toContain("34.4亿美元")
        expect(options.prompt).not.toContain("57.8亿美元")
      }
      return { result: result as T, model: "test", durationMs: 1, usage: null, toolCalls: 0 }
    }
    const run = () =>
      runContentStoryWorker({
        store: { contentStories: stories, contentDedupe: dedupe },
        aiConfig,
        reader: vi.fn(),
        runtimeDir: "/tmp/unused-story-fact-test",
        signal: new AbortController().signal,
        execute,
      })
    expect(await run()).toEqual({ processed: 1, modelCalls: 2 })
    const digest = stories.digest(stories.query([entry("streak")])[0]!.story!.id)!
    expect(digest.sentences.map(({ text }) => text)).toContain(omitted.fact)
    expect(digest.sources).toHaveLength(3)
    expect(
      publications
        .coverage()
        .map(({ itemId }) => itemId)
        .sort(),
    ).toEqual(["streak", "weekly"])
    expect(await run()).toBeNull()
    expect(calls).toBe(2)
  })

  it("关键金额须在同一句的有效出处下出现，不能用更长的数字充作覆盖", () => {
    const { tag, settle, ready, stories } = setup()
    for (const id of ["a", "b"]) tag(entry(id))
    settle(true, (id) => (id === "a" ? "累计净流出34.4亿美元。" : "单周净流出16.43亿美元。"))
    const job = ready()!
    const draft: ContentStoryFactOutput = {
      ...output(),
      assessments: [
        { itemId: "a", coverage: "full" },
        { itemId: "b", coverage: "full" },
      ],
      facts: [
        {
          fact: "累计净流出34.4亿美元",
          terms: ["34.4亿美元"],
          citations: [{ itemId: "a", spanId: "p0" }],
        },
        {
          fact: "单周净流出16.43亿美元",
          terms: ["16.43亿美元"],
          citations: [{ itemId: "b", spanId: "p0" }],
        },
      ],
      sentences: [
        { text: "累计净流出134.4亿美元", citations: [{ itemId: "a", spanId: "p0" }] },
        { text: "单周净流出16.43亿美元", citations: [{ itemId: "b", spanId: "p0" }] },
      ],
    }
    expect(checkContentStoryFacts(draft, job.materials)?.missing).toEqual([draft.facts[0]])
    expect(stories.finish(job, draft, now)).toBe(false)
    expect(stories.digest(job.id)).toBeNull()
  })

  it("只在原文明确给出日期依据时换算昨日，区间补充引文留在同一来源", () => {
    const { tag, settle, ready, stories } = setup()
    for (const id of ["daily", "weekly"]) tag(entry(id))
    settle(true, (id) =>
      id === "daily"
        ? "深潮消息，11月28日，据公开数据，昨日净流出3.8906亿美元。这是连续第8个交易日净流出，累计34.4亿美元。"
        : "周净流出16.43亿美元。统计区间为11月23日至27日。",
    )
    const job = ready()!
    const daily = [
      { itemId: "daily", spanId: "p0" },
      { itemId: "daily", spanId: "p1" },
    ]
    const weekly = [{ itemId: "weekly", spanId: "p0" }]
    const draft: ContentStoryFactOutput = {
      ...output(),
      assessments: [
        { itemId: "daily", coverage: "full" },
        { itemId: "weekly", coverage: "full" },
      ],
      facts: [
        {
          fact: "日报及累计流出",
          terms: ["11月27日", "34.4亿美元", "第8个交易日"],
          citations: daily,
        },
        { fact: "周流出", terms: ["11月23日至11月27日", "16.43亿美元"], citations: weekly },
      ],
      sentences: [
        {
          text: "11月27日净流出3.8906亿美元，为连续第八个交易日，累计34.4亿美元。",
          citations: daily,
        },
        { text: "11月23日至27日净流出16.43亿美元。", citations: weekly },
      ],
    }
    const result = checkContentStoryFacts(draft, job.materials)!
    expect(result.missing).toEqual([])
    expect(result.sentences[1]?.citations).toContainEqual({ itemId: "weekly", spanId: "p1" })
    const fakeDate = structuredClone(draft)
    fakeDate.facts[0]!.terms[0] = "11月26日"
    expect(checkContentStoryFacts(fakeDate, job.materials)).toBeNull()
    expect(stories.finish(job, draft, now)).toBe(true)
    expect(stories.digest(job.id)?.sentences[1]?.citations.at(-1)?.quote).toContain(
      "11月23日至27日",
    )
  })

  it("原文只说持续五日时，正文必须保留原口径，不能推断为交易日", () => {
    const { tag, settle, ready } = setup()
    for (const id of ["daily", "weekly"]) tag(entry(id))
    settle(true, (id) =>
      id === "daily" ? "单日净流出5.70亿美元，持续5日净流出。" : "单周净流出16.43亿美元。",
    )
    const job = ready()!
    const daily = { itemId: "daily", spanId: "p0" }
    const weekly = { itemId: "weekly", spanId: "p0" }
    const draft: ContentStoryFactOutput = {
      ...output(),
      assessments: [
        { itemId: "daily", coverage: "full" },
        { itemId: "weekly", coverage: "full" },
      ],
      facts: [
        {
          fact: "单日净流出5.70亿美元，持续5日净流出。",
          terms: ["5.70亿美元", "持续5日净流出"],
          citations: [daily],
        },
        { fact: "单周净流出16.43亿美元。", terms: ["16.43亿美元"], citations: [weekly] },
      ],
      sentences: [
        { text: "单日净流出5.70亿美元，为第五个交易日净流出。", citations: [daily] },
        { text: "单周净流出16.43亿美元。", citations: [weekly] },
      ],
    }
    expect(checkContentStoryFacts(draft, job.materials)?.missing).toEqual([draft.facts[0]])
    draft.sentences[0]!.text = draft.facts[0]!.fact
    expect(checkContentStoryFacts(draft, job.materials)?.missing).toEqual([])
    expect(contentStoryPrompt(job)).toContain("不能写成“第五个交易日”")
  })

  it("缺全文按需补读后只调用一次，沿用缓存且无关事件结果不重试", async () => {
    vi.useFakeTimers().setSystemTime(now)
    const { tag, settle, stories, dedupe } = setup()
    tag(entry("a"))
    tag(entry("b"))
    tag(entry("missing"))
    settle(false)
    const reader = {
      detail: vi.fn(async (_source: unknown, value: SourceEntry) => {
        if (value.id === "missing") throw new Error("upstream")
        return { ...value, content: `<a href="${value.url}">阅读全文</a>` }
      }),
      readability: vi.fn(async (id: string) => body(id)),
      hydrateLinkedMaterials: vi.fn(async (value: SourceEntry) => value),
    }
    const aiConfig = new AIConfigStore("/tmp/content-stories-test-no-config.json")
    vi.spyOn(aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
    let calls = 0
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      calls++
      expect(options.concurrencyLimit).toBe(5)
      expect(options.reasoningEffort).toBe("low")
      expect(options.prompt).toContain(body("a").normalize("NFKC"))
      return { result: output() as T, model: "test", durationMs: 1, usage: null, toolCalls: 0 }
    }
    const options = {
      store: { contentStories: stories, contentDedupe: dedupe },
      aiConfig,
      reader: async () => reader as unknown as FoloReader,
      runtimeDir: "/tmp/unused-content-stories",
      signal: new AbortController().signal,
      execute,
    }
    expect(await runContentStoryWorker(options)).toEqual({ processed: 1, modelCalls: 1 })
    expect(stories.query([entry("a")])[0]?.story?.status).toBe("ready")
    expect(reader.readability).toHaveBeenCalledTimes(2)
    expect(reader.detail).toHaveBeenCalledTimes(3)
    expect(stories.digest(stories.query([entry("a")])[0]!.story!.id)?.sources).toHaveLength(2)
    await runContentStoryWorker(options)
    expect(calls).toBe(1)
    expect(reader.detail).toHaveBeenCalledTimes(3)
  })

  it("部分标签等待去重不会饿死队尾，过期运行结果保持失败缓存", () => {
    const { tag, settle, stories, dedupe, db } = setup()
    for (let i = 0; i < 10; i++) tag(entry(`single-${i}`), `独立标签${i}`)
    tag(entry("a"), "最后就绪标签")
    tag(entry("b"), "最后就绪标签")
    settle()
    // 模拟前八个标签产生新的去重等待，但最后标签已经可以生成。
    for (let i = 0; i < 8; i++)
      db.prepare("INSERT OR IGNORE INTO content_dedupe_queue VALUES('owner','feed/news',?,1)").run(
        `single-${i}`,
      )
    expect(stories.plan(dedupe, now)).toBe(0)
    expect(stories.plan(dedupe, now)).toBe(1)
    const job = stories.claim(dedupe, now)!
    expect(job.items.map(({ entry }) => entry.id).sort()).toEqual(["a", "b"])
    const prepared = stories.prepare(job, dedupe, now)!
    expect(prepared).not.toBeNull()
    stories.plan(dedupe, now + 300_001)
    expect(stories.finish(prepared, output(), now + 300_001)).toBe(false)
    expect(stories.query([entry("a")])[0]?.story?.status).toBe("failed")
    expect(stories.claim(dedupe, now + 300_001)).toBeNull()
  })

  it("服务端证据分段完整覆盖全文、保持稳定并允许跨分段引用", () => {
    const text = `第一句含有Tether持仓20.51亿美元。 Second sentence preserves $100.25 amounts. ${"长句🧩内容 ".repeat(800)}最后一句。`
    const spans = contentStorySpans(text)
    expect(spans.map((span) => span.text).join("")).toBe(text)
    expect(spans).toEqual(contentStorySpans(text))
    expect(spans.every((span) => span.text.length > 0 && span.text.length <= 1200)).toBe(true)
    expect(spans.every((span) => !/[\uD800-\uDBFF]$/u.test(span.text))).toBe(true)
    expect(spans[0]?.text).toContain("20.51")
    expect(contentStorySpans("")).toEqual([])
    const { tag, settle, ready, stories } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    const response = output()
    const a = job.materials.find(({ item }) => item.entry.id === "a")!
    const expandedText = `${a.text}新增第二句还提供独立的资金来源信息。`
    const expanded = { ...a, text: expandedText, spans: contentStorySpans(expandedText) }
    const crossing = output()
    crossing.sentences[0]!.citations.push({ itemId: "a", spanId: expanded.spans[1]!.id })
    expect(
      validateContentStoryOutput(
        crossing,
        job.materials.map((material) => (material.item.entry.id === "a" ? expanded : material)),
      ),
    ).not.toBeNull()
    expect(stories.finish(job, response, now)).toBe(true)
    expect(stories.digest(job.id)!.sentences[0]!.citations[0]!.quote).toBe(a.spans[0]!.text)
    const prompt = contentStoryPrompt(job)
    expect(prompt).toContain('"spans":')
    const supplied = JSON.parse(prompt.slice(prompt.indexOf("材料：") + 3)) as Array<{
      itemId: string
      spans: Array<{ id: string; text: string }>
    }>
    expect(supplied[0]).not.toHaveProperty("text")
    expect(
      supplied
        .find((material) => material.itemId === "a")!
        .spans.map((span) => span.text)
        .join(""),
    ).toBe(a.text)
  })

  it("不截断全文，缺失及超过单篇/合计上限的材料整篇排除", () => {
    const { tag, settle, ready } = setup()
    tag(entry("a"))
    tag(entry("b"))
    settle()
    const job = ready()!
    const item = job.items[0]!
    const large = {
      ...item,
      entry: entry("large"),
      material: { ...entry("large"), content: "字".repeat(60_001) },
    }
    const missing = { ...item, entry: entry("missing"), material: null }
    const long = (id: string): ContentDedupeItem => ({
      ...item,
      entry: entry(id),
      material: { ...entry(id), content: "字".repeat(50_000) },
    })
    expect(contentStoryMaterials([large, missing])).toEqual([])
    expect(contentStoryMaterials([long("x"), long("y"), long("z")])).toHaveLength(2)
  })
})

import { DatabaseSync } from "node:sqlite"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import type { CodexJsonOptions } from "./codex"
import type { ContentAutomationPolicy } from "./content-automation-policy"
import type { ContentDedupeItem } from "./content-dedupe"
import { ContentDedupeStore } from "./content-dedupe"
import { contentStoryMaterials, ContentStoryStore } from "./content-stories"
import { contentStoryPrompt, runContentStoryWorker } from "./content-stories-worker"
import { ContentStoryPublicationStore } from "./content-story-publications"
import type { ContentTagEntry } from "./content-tags"
import { ContentTagStore } from "./content-tags"

const now = Date.parse("2026-11-17T06:00:00Z")
// 两个来源都包含可核对的同一事实，才能独立验证规则暂停和恢复时的授权。
const equivalentArticle = "北望大学校务会以八票通过新校长任命，并公布九月一日履职。"
const connections: DatabaseSync[] = []
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const db of connections.splice(0)) db.close()
})

// 可变授权模拟运行期间暂停、缩小范围及不同规则，材料准备使用真实数据库入口。
function setup(groups = [["a", "b"]], triggers = ["a", "b"]) {
  const db = new DatabaseSync(":memory:")
  connections.push(db)
  const state = {
    enabled: true,
    version: 1,
    groups,
    triggers,
    instructions: "",
    updateInstructions: "",
  }
  const groupAllowed = (entries: readonly ContentTagEntry[]) =>
    entries.length >= 2 &&
    state.groups.some(
      (group) =>
        entries.every((entry) => group.includes(entry.id)) &&
        entries.some((entry) => state.triggers.includes(entry.id)),
    )
  const policy: ContentAutomationPolicy = {
    version: () => JSON.stringify(state),
    storyInstructions: (_, update) =>
      update ? state.updateInstructions || state.instructions : state.instructions,
    storyInstructionVersion: () =>
      state.instructions || state.updateInstructions
        ? JSON.stringify([state.instructions, state.updateInstructions])
        : "",
    allows: (_, entry) => state.enabled && state.triggers.includes(entry.id),
    allowsPair: (_, left, right) => state.enabled && groupAllowed([left, right]),
    allowsGroup: (_, entries) => state.enabled && groupAllowed(entries),
    allowsPublishedGroup: (_, entries) => groupAllowed(entries),
    canHide: (_, entry, entries) =>
      state.enabled && state.triggers.includes(entry.id) && groupAllowed(entries),
  }
  const tags = new ContentTagStore(db, () => "owner")
  const dedupe = new ContentDedupeStore(db, () => "owner", undefined, policy)
  const stories = new ContentStoryStore(db, () => "owner", policy)
  const publications = new ContentStoryPublicationStore(db, () => "owner", policy)
  const add = (id: string) => {
    tags.enqueue(
      [
        {
          id,
          sourceKey: "feed/news",
          title: id,
          url: null,
          publishedAt: new Date(now - 1000).toISOString(),
          read: false,
          description: "",
        },
      ],
      now,
    )
    tags.finish(tags.claim(now)[0]!, [{ id: null, name: "同一具体事件" }])
  }
  const settle = () => {
    dedupe.plan(now)
    for (const pair of dedupe.claim(now)) dedupe.finish(pair, null)
    for (const row of db.prepare("SELECT * FROM content_dedupe_items").all()) {
      const item: ContentDedupeItem = {
        seq: Number(row.seq),
        owner: "owner",
        version: String(row.version),
        entry: JSON.parse(String(row.payload)) as ContentTagEntry,
        material: null,
        materialStatus: "missing",
      }
      dedupe.saveMaterial(item, {
        ...item.entry,
        content: `${item.entry.id}报道同一事件的完整具体事实。`,
      })
    }
  }
  const prepare = () => {
    stories.plan(dedupe, now)
    const job = stories.claim(dedupe, now)
    return job ? stories.prepare(job, dedupe, now) : null
  }
  const output = (ids: string[]) => ({
    coherent: true,
    title: "同一事件",
    coherence: "各来源报道同一事件。",
    sentences: ids.map((id) => ({
      text: `${id}报道的事实。`,
      citations: [{ itemId: id, spanId: "p0" }],
    })),
  })
  return { db, state, policy, add, dedupe, stories, publications, settle, prepare, output }
}

describe("内容引擎规则门禁", () => {
  it("去重只派发同一规则内候选，迟到结果及候选参考不能隐藏原文", () => {
    const { add, dedupe, state } = setup([["a", "b"]], ["a"])
    for (const id of ["a", "b", "outside"]) add(id)
    dedupe.plan(now)
    const pairs = dedupe.claim(now)
    expect(pairs).toHaveLength(1)
    const pair = pairs[0]!
    for (const item of pair.items) item.material = { ...item.entry, content: equivalentArticle }
    const finish = (hide: string) =>
      dedupe.finish(pair, {
        pairKey: pair.key,
        status: "decided",
        duplicate: true,
        confidence: 1,
        verdict: "equivalent",
        keepEntryId: hide === "a" ? "b" : "a",
        hideEntryId: hide,
        reason: "全文一致。",
      })
    finish("b")
    expect(dedupe.roles()).toEqual([])
    // 暂停之后不再允许派发该候选。
    state.enabled = false
    expect(dedupe.permitted(pair)).toBe(false)
    expect(dedupe.claim(now)).toEqual([])
  })

  it("去重模型执行期间缩小规则范围，缓存已付费结果但仅在恢复授权后应用", () => {
    const { add, dedupe, state, db } = setup()
    add("a")
    add("b")
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    for (const item of pair.items) item.material = { ...item.entry, content: equivalentArticle }
    state.groups = [["a", "outside"]]
    dedupe.finish(pair, {
      pairKey: pair.key,
      status: "decided",
      duplicate: true,
      confidence: 1,
      verdict: "equivalent",
      keepEntryId: "a",
      hideEntryId: "b",
      reason: "全文一致。",
    })
    expect(
      db.prepare("SELECT duplicate FROM content_dedupe_pairs WHERE pair_key=?").get(pair.key)
        ?.duplicate,
    ).toBe(1)
    expect(dedupe.roles()).toEqual([])
    state.groups = [["a", "b"]]
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(true)
    dedupe.plan(now)
    expect(dedupe.claim(now)).toEqual([])
  })

  it("既有去重关系在规则缩小或暂停后立即恢复，启用后复用比较结果", () => {
    const { add, dedupe, state } = setup()
    add("a")
    add("b")
    dedupe.plan(now)
    const pair = dedupe.claim(now)[0]!
    for (const item of pair.items) item.material = { ...item.entry, content: equivalentArticle }
    dedupe.finish(pair, {
      pairKey: pair.key,
      status: "decided",
      duplicate: true,
      confidence: 1,
      verdict: "equivalent",
      keepEntryId: "a",
      hideEntryId: "b",
      reason: "全文一致。",
    })
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(true)
    state.enabled = false
    expect(dedupe.roles()).toEqual([])
    state.enabled = true
    expect(dedupe.roles().some((role) => role.kind === "merged")).toBe(true)
    state.groups = [["a", "outside"]]
    expect(dedupe.roles()).toEqual([])
  })

  it("综述材料不能跨规则拼组，模型完成前暂停则拒绝发布", () => {
    const { add, settle, prepare, state, stories, publications, output } = setup(
      [
        ["a", "b"],
        ["c", "d"],
      ],
      ["a", "b", "c", "d"],
    )
    for (const id of ["a", "b", "c", "d"]) add(id)
    settle()
    const prepared = prepare()!
    expect(prepared.items.map((item) => item.entry.id)).toEqual(["a", "b"])
    state.enabled = false
    expect(stories.finish(prepared, output(["a", "b"]), now)).toBe(false)
    expect(publications.publishedItems()).toEqual([])
  })

  it("规则修改会重新选择材料组，范围内新组不会沿用范围外旧正文", () => {
    const { add, settle, prepare, state, stories, publications, output } = setup(
      [["a", "b", "c"]],
      ["a", "b", "c"],
    )
    for (const id of ["a", "b", "c"]) add(id)
    settle()
    const first = prepare()!
    expect(stories.finish(first, output(["a", "b", "c"]), now)).toBe(true)
    state.groups = [["a", "b"]]
    const second = prepare()!
    expect(second.materials.map((material) => material.item.entry.id)).toEqual(["a", "b"])
    expect(publications.publishedItems()).toEqual([])
    expect(stories.finish(second, output(["a", "b"]), now + 1000)).toBe(true)
    expect(publications.publishedItems()[0]?.revision).toBe(2)
    expect(publications.coverage().map((covered) => covered.itemId)).toEqual(["a", "b"])
  })

  it("最新修订越界时复用安全旧修订，已付费材料不重复请求且允许人工恢复", () => {
    const { add, settle, prepare, state, stories, publications, output } = setup(
      [["a", "b", "c"]],
      ["a", "b", "c"],
    )
    for (const id of ["a", "b"]) add(id)
    settle()
    const first = prepare()!
    expect(stories.finish(first, output(["a", "b"]), now)).toBe(true)
    add("c")
    settle()
    const second = prepare()!
    expect(stories.finish(second, output(["a", "b", "c"]), now + 1000)).toBe(true)
    expect(publications.publishedItems()[0]?.revision).toBe(2)
    state.groups = [["a", "b"]]
    expect(prepare()).toBeNull()
    expect(publications.publishedItems()[0]?.revision).toBe(1)
    expect(publications.coverage().map((covered) => covered.itemId)).toEqual(["a", "b"])
    expect(publications.restoreSource(first.id, "a", 1)).toBe(true)
    expect(publications.coverage().map((covered) => covered.itemId)).toEqual(["b"])
    expect(publications.digest(first.id)?.revision).toBe(2)
  })

  it("综述候选参考可被引用，但只有自身满足主条件的原文允许隐藏", () => {
    const { add, settle, prepare, stories, publications, output } = setup([["a", "b"]], ["a"])
    for (const id of ["a", "b"]) add(id)
    settle()
    const job = prepare()!
    expect(stories.finish(job, output(["a", "b"]), now)).toBe(true)
    expect(publications.publishedItems()).toHaveLength(1)
    expect(publications.coverage().map((covered) => covered.itemId)).toEqual(["a"])
    expect(publications.restoreSource(job.id, "a", 1)).toBe(true)
    expect(publications.coverage()).toEqual([])
  })

  it("综述引用子集必须保留至少一篇触发文章", () => {
    const { add, settle, prepare, stories, publications, output } = setup([["a", "b", "c"]], ["a"])
    for (const id of ["a", "b", "c"]) add(id)
    settle()
    const job = prepare()!
    expect(job.materials).toHaveLength(3)
    expect(stories.finish(job, output(["b", "c"]), now)).toBe(false)
    expect(stories.digest(job.id)).toBeNull()
    expect(publications.coverage()).toEqual([])
  })

  it("规则自定义Prompt进入实际模型请求，指令变动使缓存失效且创建更新切换不循环付费", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const { add, settle, state, stories, dedupe, output } = setup()
    state.instructions = "按规则要求保留关键金额。"
    state.updateInstructions = "更新时突出新增信息。"
    for (const id of ["a", "b"]) add(id)
    settle()
    const aiConfig = new AIConfigStore("/tmp/content-rule-gates-no-config.json")
    vi.spyOn(aiConfig, "read").mockResolvedValue({ provider: "codex", model: "test" })
    const prompts: string[] = []
    const execute = async <T>(options: CodexJsonOptions<T>) => {
      prompts.push(options.prompt)
      return {
        result: output(["a", "b"]) as T,
        model: "test",
        durationMs: 1,
        usage: null,
        toolCalls: 0,
      }
    }
    const options = {
      store: { contentStories: stories, contentDedupe: dedupe },
      aiConfig,
      reader: async () => {
        throw new Error("完整材料已缓存，不应重新读取。")
      },
      runtimeDir: "/tmp/unused-content-rule-gates",
      signal: new AbortController().signal,
      execute,
    }
    expect(await runContentStoryWorker(options)).toEqual({ processed: 1, modelCalls: 1 })
    expect(prompts[0]).toContain(state.instructions)
    expect(prompts[0]).toContain("每句话独立表达一个有来源支持的事实")
    await runContentStoryWorker(options)
    expect(prompts).toHaveLength(1)
    state.groups = [["a", "b", "unused"]]
    await runContentStoryWorker(options)
    expect(prompts).toHaveLength(1)
    state.updateInstructions = "更新时优先说明新增金额和来源。"
    expect(await runContentStoryWorker(options)).toEqual({ processed: 1, modelCalls: 1 })
    expect(prompts[1]).toContain(state.updateInstructions)
    await runContentStoryWorker(options)
    expect(prompts).toHaveLength(2)
  })

  it("Prompt在模型执行期间改变时拒绝旧指令生成的迟到结果", () => {
    const { add, settle, prepare, state, stories, output } = setup()
    state.instructions = "保留具体数字。"
    for (const id of ["a", "b"]) add(id)
    settle()
    const job = prepare()!
    expect(contentStoryPrompt(job, stories.instructions(job))).toContain(state.instructions)
    state.instructions = "保留数字并清楚说明各自来源。"
    expect(stories.permitted(job)).toBe(false)
    expect(stories.finish(job, output(["a", "b"]), now)).toBe(false)
  })

  it("首次切换显式接纳同材料的安全旧结果，暂停时可迁移且后续Prompt仍正常失效", () => {
    const { add, settle, prepare, state, stories, output, db } = setup()
    for (const id of ["a", "b"]) add(id)
    settle()
    const legacy = prepare()!
    expect(stories.finish(legacy, output(["a", "b"]), now)).toBe(true)
    // 旧版本没有指令映射表记录，保留其原签名快照与成功正文。
    db.prepare("DELETE FROM content_story_instruction_versions").run()
    const before = db.prepare("SELECT body,material_signatures FROM content_story_revisions").all()
    state.instructions = "迁移时接通当前规则的写作要求。"
    state.enabled = false
    expect(stories.adoptPublishedInstructionBaseline()).toEqual({
      adopted: 1,
      skipped: 0,
      alreadyApplied: false,
    })
    expect(
      db.prepare("SELECT body,material_signatures FROM content_story_revisions").all(),
    ).toEqual(before)
    state.enabled = true
    expect(prepare()).toBeNull()
    state.instructions = "用户后来主动修改了写作要求。"
    expect(stories.adoptPublishedInstructionBaseline()).toEqual({
      adopted: 0,
      skipped: 0,
      alreadyApplied: true,
    })
    const updated = prepare()!
    expect(updated).not.toBeNull()
    expect(stories.finish(updated, output(["a", "b"]), now + 1000)).toBe(true)
    expect(stories.digest(legacy.id)?.revision).toBe(2)
  })

  it("首次基线迁移不接纳跨范围组或正文签名已经变化的旧结果", () => {
    const outside = setup([["a", "b", "c"]], ["a", "b", "c"])
    for (const id of ["a", "b", "c"]) outside.add(id)
    outside.settle()
    const old = outside.prepare()!
    expect(outside.stories.finish(old, outside.output(["a", "b", "c"]), now)).toBe(true)
    outside.db.prepare("DELETE FROM content_story_instruction_versions").run()
    outside.state.groups = [["a", "b"]]
    outside.state.instructions = "迁移接通规则。"
    expect(outside.stories.adoptPublishedInstructionBaseline()).toEqual({
      adopted: 0,
      skipped: 1,
      alreadyApplied: false,
    })
    expect(outside.prepare()?.items.map((item) => item.entry.id)).toEqual(["a", "b"])

    const changed = setup()
    for (const id of ["a", "b"]) changed.add(id)
    changed.settle()
    const prior = changed.prepare()!
    expect(changed.stories.finish(prior, changed.output(["a", "b"]), now)).toBe(true)
    changed.db.prepare("DELETE FROM content_story_instruction_versions").run()
    changed.db
      .prepare(
        "UPDATE content_dedupe_items SET material=json_set(material,'$.content','正文已发生实质变化。') WHERE item_id='a'",
      )
      .run()
    changed.state.instructions = "迁移接通规则。"
    expect(changed.stories.adoptPublishedInstructionBaseline()).toEqual({
      adopted: 0,
      skipped: 1,
      alreadyApplied: false,
    })
  })

  it("发布缓存跟随规则变化，暂停保留综述阅读且恢复原文，范围缩小退出列表", () => {
    const { add, settle, prepare, state, stories, publications, output } = setup()
    for (const id of ["a", "b"]) add(id)
    settle()
    const prepared = prepare()!
    expect(stories.finish(prepared, output(["a", "b"]), now)).toBe(true)
    expect(publications.publishedItems()).toHaveLength(1)
    expect(publications.coverage()).toHaveLength(2)
    const version = publications.version()
    state.enabled = false
    expect(publications.version()).not.toBe(version)
    expect(publications.publishedItems()).toHaveLength(1)
    expect(publications.coverage()).toEqual([])
    state.enabled = true
    state.groups = [["a", "outside"]]
    expect(publications.publishedItems()).toEqual([])
    expect(publications.coverage()).toEqual([])
    expect(publications.digest(prepared.id)).not.toBeNull()
    // 正文签名的验证继续走原入口，不能因规则门禁绕过完整材料保护。
    expect(contentStoryMaterials(prepared.items)).toHaveLength(2)
  })
})

import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import type { Server } from "node:http"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AIConfigStore } from "./ai-config"
import { FoloChat } from "./chat"
import { DECISIONS_CANONICAL_MODEL, defaultDecisionsSettings } from "./decisions-config"
import { externalApi } from "./external-api"
import { FoloReader } from "./folo"
import { nativeReaderApi } from "./native-reader-api"
import { requestDecisions } from "./openrouter-decisions"
import { runEntryProcessing } from "./processing-engine"
import { ProcessingTrial } from "./processing-trial"
import { ResearchSelectionError } from "./research-selection"
import { createInformationServer, verifyWebBuild } from "./server"
import { Store } from "./store"
import { WebAuthError } from "./web-auth"

// 使用真实 SQLite 和本机 HTTP，覆盖 Cookie 与静态文件的服务边界。
describe("information HTTP server", () => {
  let directory: string
  let webRoot: string
  let store: Store
  let server: Server
  let port: number
  let aiConfig: AIConfigStore
  let chat: FoloChat
  let trial: ProcessingTrial
  const authenticate = vi.fn<(token: string) => Promise<void>>()
  const researchHandler =
    vi.fn<
      (
        method: string,
        path: string,
        body: unknown,
        signal?: AbortSignal,
      ) => Promise<object | undefined>
    >()

  const productionHtml =
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>'

  beforeEach(async () => {
    researchHandler.mockReset().mockResolvedValue(undefined)
    directory = await mkdtemp(join(tmpdir(), "folo-information-server-"))
    webRoot = join(directory, "web")
    await mkdir(join(webRoot, "assets"), { recursive: true })
    await writeFile(join(webRoot, "index.html"), productionHtml)
    await writeFile(join(webRoot, "assets/app.js"), 'document.title = "Information"')
    await writeFile(join(directory, "private.txt"), "outside-build-secret")
    await symlink(join(directory, "private.txt"), join(webRoot, "linked.txt"))
    store = new Store(":memory:")
    store.bindOwner("test-owner")
    store.replaceSources([
      { key: "feed/1", kind: "feed", id: "1", title: "Test feed", view: 0, category: null },
    ])
    store.saveEntry({
      id: "entry-1",
      sourceKey: "feed/1",
      title: "Article",
      url: "https://example.com/article",
      publishedAt: "2026-09-08T00:00:00Z",
      read: false,
      content: "private-raw-content",
      description: null,
    })
    store.enqueue({ kind: "scan", sourceKey: "feed/1" })
    // 先取得系统分配的空闲端口，再传入服务的 Host 白名单。
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject)
      probe.listen(0, "127.0.0.1", resolve)
    })
    const address = probe.address()
    if (!address || typeof address === "string") throw new Error("missing_test_port")
    port = address.port
    await new Promise<void>((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve())),
    )
    authenticate.mockReset().mockImplementation(async (token) => {
      if (token !== "valid-one-time-token") throw new WebAuthError(401, "authorization")
    })
    aiConfig = new AIConfigStore(join(directory, "ai.json"))
    await aiConfig.save({ provider: "qianwen", model: "qwen3.8-flash", apiKey: "private-test-key" })
    chat = new FoloChat({
      store,
      aiConfig,
      runtimeDir: directory,
      reader: async () =>
        new FoloReader({ apiUrl: "https://api.folo.is", token: "unused-test-token" }),
    })
    trial = new ProcessingTrial({ store, aiConfig, runtimeDir: directory })
    server = createInformationServer(
      store,
      webRoot,
      port,
      "http://local.folo.is",
      authenticate,
      {
        config: aiConfig,
        chat,
        trial,
      },
      undefined,
      [
        externalApi({ store, configPath: join(directory, "integrations.json") }),
        { handle: researchHandler },
        nativeReaderApi({
          store,
          aiConfig,
          // 本地读取不得调用用于官方同步的 reader。
          getReader: async () => {
            throw new Error("unexpected_official_read")
          },
        }),
      ],
    )
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", resolve)
    })
  })

  it("编辑器首屏汇总只鉴权一次，拒绝过期凭据且不泄露正文", async () => {
    // HTTP 同源读取沿用既有只读 POST 和一次性凭据校验。
    const headers = { ...signedHeaders, "X-Folo-Read": "1" }
    const result = await request("/information/v1/automation/editor", { method: "POST", headers })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      editor: { revision: 0, releases: [] },
      effective: { revision: 0 },
      upgrade: { expectedRevision: 0 },
    })
    expect(result.body).not.toContain("private-raw-content")
    expect(authenticate).toHaveBeenCalledTimes(1)
    const rejected = await request("/information/v1/automation/editor", {
      method: "POST",
      headers: { ...headers, "X-Folo-One-Time-Token": "expired" },
    })
    expect(rejected.status).toBe(401)
    expect(JSON.parse(rejected.body)).toEqual({ error: "authorization" })
  })

  it("旧前端的读写请求在鉴权和修改前被拒绝，响应说明当前发布号", async () => {
    vi.stubEnv("FOLO_INFORMATION_RELEASE_ID", "new-release")
    try {
      for (const method of ["POST", "PUT"]) {
        const result = await request("/information/v1/rules", {
          method,
          headers: { ...signedHeaders, "X-Folo-Local-Release": "old-release" },
          body: {},
        })
        expect(result.status).toBe(409)
        expect(result.headers["x-folo-local-release"]).toBe("new-release")
        expect(JSON.parse(result.body)).toEqual({ error: "local_release_mismatch" })
      }
      expect(authenticate).not.toHaveBeenCalled()
      expect(store.automation.draft().revision).toBe(0)
      const page = await request("/information")
      expect(page.status).toBe(200)
      expect(page.headers["x-folo-local-release"]).toBe("new-release")
      const current = await request("/information/v1/automation/editor", {
        method: "POST",
        headers: { ...signedHeaders, "X-Folo-Read": "1", "X-Folo-Local-Release": "new-release" },
      })
      expect(current.status).toBe(200)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("HTTP 同域只读 POST 保留 Origin 和新凭据检查，不能携带写入内容", async () => {
    const headers = { ...signedHeaders, "X-Folo-Read": "1" }
    const result = await request("/information/v1/configuration", { method: "POST", headers })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({ revision: 0, releases: [] })
    expect(
      (await request("/information/v1/integrations/settings", { method: "POST", headers })).status,
    ).toBe(200)
    authenticate.mockClear()
    const noOrigin = {
      Host: "local.folo.is",
      "X-Folo-One-Time-Token": "valid-one-time-token",
      "X-Folo-Read": "1",
    }
    for (const origin of [undefined, "http://evil.example"]) {
      expect(
        (
          await request("/information/v1/configuration", {
            method: "POST",
            headers: { ...noOrigin, ...(origin ? { Origin: origin } : {}) },
          })
        ).status,
      ).toBe(403)
    }
    expect(authenticate).not.toHaveBeenCalled()
    expect(
      (
        await request("/information/v1/configuration", {
          method: "POST",
          headers: { ...headers, "X-Folo-One-Time-Token": "expired" },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await request("/information/v1/global-instructions", {
          method: "POST",
          headers,
          body: { expectedRevision: 0, markdown: "不能写入" },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request("/information/v1/configuration", {
          method: "POST",
          headers: { ...headers, "X-Folo-Read": "PUT" },
        })
      ).status,
    ).toBe(400)
    expect((await request("/information/api/settings", { method: "POST", headers })).status).toBe(
      200,
    )
    expect(store.automation.draft().revision).toBe(0)
  })

  it("选材研究使用有正文的授权POST，不能被只读协议或跨域请求触发", async () => {
    const body = {
      target: { kind: "selection", entries: [{ sourceKey: "feed/1", entryId: "entry-1" }] },
    }
    const endpoint = "/information/v1/research-selections/preview"
    researchHandler.mockResolvedValue({ preview: { selectionCount: 1, estimatedModelCalls: 0 } })
    expect(
      (
        await request(endpoint, {
          method: "POST",
          headers: { ...signedHeaders, Origin: "http://evil.example" },
          body,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await request(endpoint, {
          method: "POST",
          headers: { ...signedHeaders, "X-Folo-Read": "1" },
          body,
        })
      ).status,
    ).toBe(400)
    expect(researchHandler).not.toHaveBeenCalled()
    const result = await request(endpoint, { method: "POST", headers: signedHeaders, body })
    expect(result.status).toBe(200)
    expect(researchHandler).toHaveBeenCalledWith(
      "POST",
      "/research-selections/preview",
      body,
      expect.any(AbortSignal),
    )
  })

  it("选材失效和账号变化明确返回冲突，未知材料返回找不到", async () => {
    for (const [code, status] of [
      ["stale_selection", 409],
      ["owner_changed", 409],
      ["invalid_target", 404],
      ["material_missing", 400],
    ] as const) {
      researchHandler.mockRejectedValueOnce(new ResearchSelectionError(code))
      const result = await request("/information/v1/research-selections/run", {
        method: "POST",
        headers: signedHeaders,
        body: {},
      })
      expect(result.status).toBe(status)
      expect(JSON.parse(result.body)).toEqual({ error: code })
    }
  })

  it("浏览器断开选材研究POST会取消模型执行", async () => {
    let started!: () => void, cancelled!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const aborted = new Promise<void>((resolve) => {
      cancelled = resolve
    })
    researchHandler.mockImplementation(async (_method, _path, _body, signal) => {
      started()
      await new Promise<void>((resolve) =>
        signal!.addEventListener(
          "abort",
          () => {
            cancelled()
            resolve()
          },
          { once: true },
        ),
      )
      throw new ResearchSelectionError("owner_changed")
    })
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: "/information/v1/research-selections/run",
      method: "POST",
      headers: signedHeaders,
    })
    req.on("error", () => {})
    req.end("{}")
    await ready
    req.destroy()
    await aborted
  })

  it("外接配置复用主站授权，保存私有密钥后不通过响应泄露", async () => {
    const endpoint = "/information/v1/integrations/settings"
    expect((await request(endpoint, { method: "GET" })).status).toBe(403)
    const saved = await request(endpoint, {
      method: "PUT",
      headers: signedHeaders,
      body: {
        notion: {
          enabled: true,
          token: "private-notion-test-token",
          parentPageId: "11111111-1111-4111-8111-111111111111",
        },
      },
    })
    expect(saved.status).toBe(200)
    expect(saved.body).not.toContain("private-notion-test-token")
    expect(JSON.parse(saved.body)).toMatchObject({ integrations: { notion: { enabled: true } } })
    const read = await request(endpoint, { headers: signedHeaders })
    expect(read.status).toBe(200)
    expect(read.body).not.toContain("token")
    expect(
      (
        await request("/information/v1/exports/not-a-uuid/confirm", {
          method: "POST",
          headers: signedHeaders,
          body: {},
        })
      ).status,
    ).toBe(400)
  })

  it("生产主站和信息工作台同域共存，客户端路由可直接打开", async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    const mainRoot = join(directory, "main-web")
    await mkdir(join(mainRoot, "assets"), { recursive: true })
    await writeFile(join(mainRoot, "index.html"), productionHtml.replace("root", "main-root"))
    await writeFile(join(mainRoot, "assets/main.js"), "export default 'main'")
    server = createInformationServer(
      store,
      webRoot,
      port,
      "http://local.folo.is",
      authenticate,
      undefined,
      mainRoot,
    )
    await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen))
    expect((await request("/")).body).toContain("main-root")
    expect((await request("/action?scope=processing_service")).body).toContain("main-root")
    expect((await request("/information")).body).not.toContain("main-root")
    expect((await request("/assets/main.js")).status).toBe(200)
    expect((await request("/assets/missing.js")).status).toBe(404)
    expect((await request("/information-static/assets/app.js")).body).toContain("Information")
  })

  afterEach(async () => {
    if (server?.listening) {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
    store?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  // 保留原始路径，防止 fetch 在发出请求前规范化 ../ 而掩盖目录穿越。
  function request(
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) {
    return new Promise<{
      status: number
      body: string
      headers: import("node:http").IncomingHttpHeaders
    }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: options.method ?? "GET",
          headers: options.headers,
        },
        (response) => {
          const chunks: Buffer[] = []
          response.on("data", (chunk: Buffer) => chunks.push(chunk))
          response.on("error", reject)
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
              headers: response.headers,
            }),
          )
        },
      )
      req.on("error", reject)
      req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
    })
  }

  it("旧范围升级前保存规则返回409，授权升级后原子进入规则范围", async () => {
    const initial = store.automation.draft()
    store.automation.saveDraft(
      {
        ...initial.config,
        rules: [
          {
            id: "legacy",
            ownerId: "test-owner",
            name: "旧规则",
            enabled: true,
            order: 0,
            version: 1,
            executionLocation: "processing_service",
            when: { all: true },
            actions: [{ type: "ai_transform", prompt: "摘要" }],
          },
        ],
      },
      0,
    )
    store.automation.publish(1, { mode: "future" }, "11111111-1111-4111-8111-111111111111")
    store.schedule.save(
      {
        sourceKeys: ["feed/1"],
        historySince: "2026-09-01T00:00:00.000Z",
        enabled: false,
        timeZone: "Asia/Shanghai",
      },
      0,
    )
    const denied = await request("/information/v1/rules/legacy/activate", {
      method: "PUT",
      headers: signedHeaders,
      body: {},
    })
    expect(denied.status).toBe(409)
    expect(JSON.parse(denied.body)).toEqual({ error: "legacy_scope_migration_required" })
    const preview = await request("/information/v1/rules/upgrade-preview", {
      headers: signedHeaders,
    })
    expect(preview.status).toBe(200)
    expect(JSON.parse(preview.body)).toMatchObject({ required: true, supported: true })
    const upgraded = await request("/information/v1/rules/upgrade", {
      method: "POST",
      headers: signedHeaders,
      body: {
        expectedRevision: 1,
        expectedScheduleRevision: 1,
        requestId: "22222222-2222-4222-8222-222222222222",
      },
    })
    expect(upgraded.status).toBe(200)
    expect(JSON.parse(upgraded.body)).toMatchObject({
      revision: 2,
      schedule: { config: { scope: { mode: "rules" }, enabled: false } },
    })
  })

  // 官方操作仍核验新凭据；纯本地读取使用下面独立的工作区会话。
  const signedHeaders = {
    Host: "local.folo.is",
    Origin: "http://local.folo.is",
    "X-Folo-One-Time-Token": "valid-one-time-token",
  }

  it("offline Decisions flows through HTTP settings, dedicated transport, rule publication, audit and shutdown", async () => {
    const local = await localHeaders()
    const path = "/information/v1/processing/decisions-settings"
    const read = await request(path, { method: "POST", headers: { ...local, "X-Folo-Read": "1" } })
    expect(JSON.parse(read.body)).toMatchObject({
      enabled: false,
      mode: "observe",
      hasApiKey: false,
    })
    const input = {
      ...defaultDecisionsSettings,
      enabled: true,
      mode: "apply",
      apiKey: "offline-decision-key",
    }
    expect((await request(path, { method: "PUT", headers: local, body: input })).status).toBe(403)
    const saved = await request(path, { method: "PUT", headers: signedHeaders, body: input })
    expect(saved.status).toBe(200)
    expect(saved.body).not.toContain(input.apiKey)
    expect(JSON.parse(saved.body)).toMatchObject({ enabled: true, hasApiKey: true })
    const draft = store.automation.draft()
    store.automation.saveDraft(
      {
        ...draft.config,
        formatVersion: 5,
        rules: [
          {
            id: "offline-noise",
            ownerId: "test-owner",
            name: "Fixture noise",
            enabled: true,
            order: 0,
            version: 1,
            executionLocation: "processing_service",
            when: {
              anyOf: [
                {
                  allOf: [
                    {
                      field: "entry_tag",
                      operator: "contains_any",
                      value: ["signal:social_chatter"],
                      minConfidence: 0.95,
                    },
                  ],
                },
              ],
            },
            actions: [{ type: "reading_decision", visibility: "hide" }],
          },
        ],
      },
      draft.revision,
    )
    store.automation.publish(draft.revision + 1, { mode: "future" }, randomUUID())
    for (const target of store.automation.inputs())
      store.processingState.setMaterial(target, "complete")
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body)) as {
        state: object
        questions: Record<string, { type: string }>
      }
      expect(payload).not.toHaveProperty("messages")
      return new Response(
        JSON.stringify({
          model: DECISIONS_CANONICAL_MODEL,
          provider: "OpenAI",
          id: "offline-http",
          answers: Object.fromEntries(
            Object.entries(payload.questions).map(([id, question]) => [
              id,
              question.type === "noul"
                ? { type: "noul", noul: id === "contribution" ? 0.01 : 0.99 }
                : { type: "choice", choice: id === "contribution_evidence" ? "none" : "E000001" },
            ]),
          ),
          usage: { input_tokens: 100, output_tokens: 5, cost: 0.00001 },
        }),
      )
    })
    const execute = vi.fn(async () => {
      throw new Error("must not generate")
    })
    const result = await runEntryProcessing({
      store,
      aiConfig,
      execute,
      decisionsExecute: (input) => requestDecisions({ ...input, fetcher }),
      sourceKeys: ["feed/1"],
      runtimeDir: directory,
      historySince: "2026-09-01T00:00:00Z",
      signal: new AbortController().signal,
    })
    expect(result.completed).toBe(1)
    const published = store.processingState.published()[0]!
    expect(published.decision.status).toBe("hide")
    const audit = await request("/information/v1/processing/decisions-audit", {
      method: "POST",
      headers: { ...local, "X-Folo-Read": "1" },
    })
    expect(audit.status).toBe(200)
    expect(JSON.parse(audit.body).records[0]).toMatchObject({
      inputSeq: published.input.seq,
      model: DECISIONS_CANONICAL_MODEL,
      usage: { cost: 0.00001 },
    })
    expect(audit.body).not.toContain(input.apiKey)
    const disabled = await request(path, {
      method: "PUT",
      headers: signedHeaders,
      body: { ...defaultDecisionsSettings, enabled: false },
    })
    expect(JSON.parse(disabled.body)).toMatchObject({ enabled: false, hasApiKey: true })
    expect(store.processingState.published()[0]?.decisionId).toBe(published.decisionId)
    expect(store.entry("feed/1", "entry-1")?.read).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(await aiConfig.execution()).toEqual({ apiKey: "private-test-key" })
  })

  it("文章 AI 记录仅允许已授权的单篇读取，拒绝枚举、含凭据链接和记录写入", async () => {
    const path = "/information/v1/processing/article-records"
    const headers = { ...(await localHeaders()), "X-Folo-Read": "1" }
    const result = await request(`${path}?id=entry-1&sourceKey=feed%2F1`, {
      method: "POST",
      headers,
    })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toMatchObject({
      selected: { id: "entry-1", sourceKey: "feed/1" },
      journalUnavailable: false,
    })
    expect(result.body).not.toContain("private-raw-content")
    for (const query of [
      "",
      "?id=entry-1&url=https%3A%2F%2Fexample.org%2Fone",
      "?url=https%3A%2F%2Fexample.org%2Fa%3Ftoken%3Dfixture-private",
    ]) {
      expect((await request(path + query, { method: "POST", headers })).status).toBe(400)
    }
    expect(
      (
        await request(`${path}?id=entry-1`, {
          method: "POST",
          headers: { ...headers, Origin: "http://outside.example" },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await request(path, {
          method: "POST",
          headers: await localHeaders(),
          body: { id: "entry-1" },
        })
      ).status,
    ).toBe(403)
    expect(store.entry("feed/1", "entry-1")?.read).toBe(false)
  })

  async function localHeaders() {
    const headers = { Host: "local.folo.is", Origin: "http://local.folo.is" }
    const result = await request("/information/api/local-read-session", {
      method: "POST",
      headers,
      body: { ownerId: "test-owner" },
    })
    expect(result.status).toBe(200)
    const access = JSON.parse(result.body) as { token: string; ownerId: string }
    expect(access.ownerId).toBe("test-owner")
    return { ...headers, "X-Folo-Local-Read-Token": access.token }
  }

  it("标签排队要求官方授权及规则命中，状态查询允许本地只读票据", async () => {
    const entries = [
      {
        id: "tag-only",
        sourceKey: "feed/1",
        title: "OpenRouter Agent循环防护",
        url: null,
        publishedAt: "2020-01-01T00:00:00Z",
        read: false,
        description: "循环检测与费用上限",
      },
    ]
    const queued = await request("/information/v1/processing/content-tags/query", {
      method: "POST",
      headers: signedHeaders,
      body: { entries },
    })
    expect(queued.status).toBe(200)
    expect(JSON.parse(queued.body)).toMatchObject({
      entries: [{ id: "tag-only", status: "excluded" }],
    })
    // 登录成功不等于规则授权；没有已发布标签规则时不能领取模型任务。
    expect(store.contentTags.claim()).toEqual([])
    const headers = await localHeaders()
    const refs = encodeURIComponent(JSON.stringify([{ id: "tag-only", sourceKey: "feed/1" }]))
    const read = await request(`/information/v1/processing/content-tags?entries=${refs}`, {
      method: "POST",
      headers: { ...headers, "X-Folo-Read": "1" },
    })
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body)).toMatchObject({
      entries: [{ id: "tag-only", status: "excluded" }],
    })
    const denied = await request("/information/v1/processing/content-tags/query", {
      method: "POST",
      headers,
      body: { entries },
    })
    expect(denied.status).toBe(403)
    expect(store.schedule.pendingTriggers()).toHaveLength(0)
  })

  it("新标签综述状态只读取本地缓存，不以只读票据提交生成", async () => {
    const headers = await localHeaders()
    const refs = encodeURIComponent(JSON.stringify([{ id: "story-ref", sourceKey: "feed/1" }]))
    const plan = vi.spyOn(store.contentStories, "plan")
    const result = await request(`/information/v1/processing/content-stories?entries=${refs}`, {
      method: "POST",
      headers: { ...headers, "X-Folo-Read": "1" },
    })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toEqual({
      entries: [{ id: "story-ref", sourceKey: "feed/1", story: null }],
    })
    expect(plan).not.toHaveBeenCalled()
    const denied = await request("/information/v1/processing/content-stories", {
      method: "POST",
      headers,
      body: { entries: [] },
    })
    expect(denied.status).toBe(403)
    expect(plan).not.toHaveBeenCalled()
    const malformed = await request(
      `/information/v1/processing/content-stories?entries=${encodeURIComponent(JSON.stringify([{ id: "one", sourceKey: "generated:story" }]))}`,
      { method: "POST", headers: { ...headers, "X-Folo-Read": "1" } },
    )
    expect(malformed.status).toBe(400)
  })

  it("官方授权不可用时，本地结果、规则、设置和查询仍可读取", async () => {
    // 故意让云端鉴权失败，证明成功读取没有偷偷申请或交换官方凭证。
    authenticate.mockRejectedValue(new WebAuthError(401, "authorization"))
    const headers = await localHeaders()
    for (const path of [
      "/information/api/snapshot",
      "/information/api/settings",
      "/information/v1/automation/editor",
      "/information/v1/rules",
      "/information/v1/processing/entry-results",
      "/information/v1/processing/model-settings",
    ]) {
      const result = await request(path, {
        method: "POST",
        headers: { ...headers, "X-Folo-Read": "1" },
      })
      expect(result.status, path).toBe(200)
    }
    const query = await request("/information/v1/processing/semantics/query", {
      method: "POST",
      headers,
      body: {},
    })
    expect(query.status).toBe(200)
    const collections = await request("/information/v1/processing/generated-feed/items", {
      method: "POST",
      headers,
      body: { mode: "collections" },
    })
    expect(collections.status).toBe(200)
    expect(
      researchHandler.mock.calls.some(([, path]) => path === "/processing/generated-feed/items"),
    ).toBe(false)
    expect(authenticate).not.toHaveBeenCalled()
  })

  it("本地票据不能运行模型、写入规则或触发外部同步", async () => {
    const headers = await localHeaders()
    const run = vi.spyOn(trial, "run")
    researchHandler.mockClear()
    for (const [method, path, body] of [
      ["PUT", "/information/v1/configuration", {}],
      ["POST", "/information/v1/rules/trial", {}],
      ["POST", "/information/v1/processing/list-loaded", {}],
      ["POST", "/information/v1/research-selections/preview", {}],
      ["POST", "/information/v1/exports", {}],
      [
        "POST",
        "/information/v1/processing/generated-feed/items",
        { mode: "collections", refresh: true },
      ],
      ["POST", "/information/api/chat", {}],
    ] as const) {
      const result = await request(path, { method, headers, body })
      expect(result.status, path).toBe(403)
      expect(JSON.parse(result.body)).toEqual({ error: "local_read_only" })
    }
    expect(run).not.toHaveBeenCalled()
    expect(researchHandler).not.toHaveBeenCalled()
    expect(authenticate).not.toHaveBeenCalled()
    expect(store.automation.draft().revision).toBe(0)
  })

  it("本地会话要求同源和已有账号，撤销后不能继续读取", async () => {
    const endpoint = "/information/api/local-read-session"
    const invalidHeaders: Record<string, string>[] = [
      { Host: "local.folo.is" },
      { Host: "local.folo.is", Origin: "http://evil.example" },
      { Host: "evil.example", Origin: "http://evil.example" },
    ]
    for (const headers of invalidHeaders) {
      expect(
        (await request(endpoint, { method: "POST", headers, body: { ownerId: null } })).status,
      ).toBe(403)
    }
    expect(
      (
        await request(endpoint, {
          method: "POST",
          headers: { Host: "local.folo.is", Origin: "http://local.folo.is" },
          body: { ownerId: "another-owner" },
        })
      ).status,
    ).toBe(403)
    const headers = await localHeaders()
    const path = "/information/v1/rules"
    expect(
      (await request(path, { headers: { ...headers, Origin: "http://evil.example" } })).status,
    ).toBe(403)
    expect((await request(`${endpoint}/revoke`, { method: "POST", headers })).status).toBe(200)
    expect((await request(path, { headers })).status).toBe(401)
    expect(authenticate).not.toHaveBeenCalled()
  })

  it("汇总读态批次仅交换一次官方凭据并在写入前核验账号和发布号", async () => {
    const path = "/information/v1/processing/stories/reader-states"
    const write = vi
      .spyOn(store.reading, "generatedStoryState")
      .mockImplementation((storyId, changes) => ({
        storyId,
        read: changes?.read ?? false,
        readRevision: changes?.read ? (changes.revision ?? 1) : 0,
        collected: changes?.collected ?? false,
        collectedAt: null,
        hasImportantUpdate: false,
        link: null,
      }))
    const body = {
      expectedOwnerId: "test-owner",
      changes: [
        { storyId: "ctr_a", revision: 2, read: true },
        { storyId: "ctr_b", collected: true },
      ],
    }
    const submit = (headers: Record<string, string> = signedHeaders, payload = body) =>
      request(path, { method: "POST", headers, body: payload })
    vi.stubEnv("FOLO_INFORMATION_RELEASE_ID", "current")
    try {
      const local = await submit(await localHeaders())
      expect(local.status).toBe(403)
      expect(JSON.parse(local.body)).toEqual({ error: "local_read_only" })
      const stale = await submit({ ...signedHeaders, "X-Folo-Local-Release": "stale" })
      expect(stale.status).toBe(409)
      expect(JSON.parse(stale.body)).toEqual({ error: "local_release_mismatch" })
      expect(authenticate).not.toHaveBeenCalled()

      const expired = await submit({ ...signedHeaders, "X-Folo-One-Time-Token": "expired" })
      expect(expired.status).toBe(401)
      const wrongOwner = await submit(signedHeaders, { ...body, expectedOwnerId: "old-owner" })
      expect(wrongOwner.status).toBe(403)
      expect(JSON.parse(wrongOwner.body)).toEqual({ error: "account_mismatch" })
      expect(write).not.toHaveBeenCalled()
      authenticate.mockClear()

      const verified = await submit(signedHeaders)
      expect(verified.status).toBe(200)
      expect(authenticate).toHaveBeenCalledExactlyOnceWith("valid-one-time-token")
      expect(write.mock.calls).toEqual([
        ["ctr_a", { revision: 2, read: true }],
        ["ctr_b", { collected: true }],
      ])
      expect(JSON.parse(verified.body)).toMatchObject({
        results: [
          { storyId: "ctr_a", state: { read: true } },
          { storyId: "ctr_b", state: { collected: true } },
        ],
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("AI 试运行仍先检查同源登录，仅显式 trial 请求执行模型", async () => {
    const run = vi.spyOn(trial, "run").mockRejectedValue(new Error("model_failure"))
    const unauthorized = await request("/information/v1/rules/trial", {
      method: "POST",
      headers: { Host: "local.folo.is", Origin: "http://local.folo.is" },
      body: {},
    })
    expect(unauthorized.status).toBe(401)
    expect(run).not.toHaveBeenCalled()
    const result = await request("/information/v1/rules/trial", {
      method: "POST",
      headers: signedHeaders,
      body: { sample: "test" },
    })
    expect(run).toHaveBeenCalledTimes(1)
    expect(result.status).toBe(500)
    expect(JSON.parse(result.body)).toEqual({ error: "internal_error" })
  })
  it("规则接口复用主站授权，草稿冲突与真实原文预览可追踪", async () => {
    // 新接口与摘要/聊天共用账号核验，不能用旧 Cookie 绕过一次性凭据。
    expect(
      (
        await request("/information/v1/configuration", {
          headers: { Host: "local.folo.is", Origin: "http://local.folo.is" },
        })
      ).status,
    ).toBe(401)
    const initial = await request("/information/v1/configuration", { headers: signedHeaders })
    expect(initial.status).toBe(200)
    const browserHeaders = {
      Host: "local.folo.is",
      "Sec-Fetch-Site": "same-origin",
      "X-Folo-One-Time-Token": "valid-one-time-token",
    }
    expect(
      (await request("/information/v1/configuration", { headers: browserHeaders })).status,
    ).toBe(200)
    expect(
      (
        await request("/information/v1/configuration", {
          headers: { ...browserHeaders, "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await request("/information/v1/global-instructions", {
          method: "PUT",
          headers: browserHeaders,
          body: { expectedRevision: 0, markdown: "缺少 Origin" },
        })
      ).status,
    ).toBe(403)
    expect(JSON.parse(initial.body)).toMatchObject({
      revision: 0,
      config: { ownerId: "test-owner" },
      releases: [],
    })
    const rule = {
      name: "尚未同步的标签",
      enabled: true,
      executionLocation: "processing_service",
      when: {
        anyOf: [{ allOf: [{ field: "visible_length", operator: "lt", value: 50 }] }],
      },
      actions: [{ type: "ai_transform", prompt: "合并同一事件" }],
    }
    expect(
      (
        await request("/information/v1/rules", {
          method: "POST",
          headers: signedHeaders,
          body: { expectedRevision: 0, rule },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await request("/information/v1/global-instructions", {
          method: "PUT",
          headers: signedHeaders,
          body: { expectedRevision: 0, markdown: "过期编辑" },
        })
      ).status,
    ).toBe(409)
    const preview = await request("/information/v1/rules/preview", {
      method: "POST",
      headers: signedHeaders,
      body: { sourceKey: "feed/1", entryId: "entry-1" },
    })
    expect(preview.status).toBe(200)
    expect(JSON.parse(preview.body)).toMatchObject({
      input: { entry_content: "private-raw-content", read: false },
      matches: [{ state: "unknown" }],
      blocksFinalPresentation: true,
    })
    const malformed = { ...rule, when: { anyOf: [] } }
    expect(
      (
        await request("/information/v1/rules", {
          method: "POST",
          headers: signedHeaders,
          body: { expectedRevision: 1, rule: malformed },
        })
      ).status,
    ).toBe(400)
    expect(store.automation.draft().revision).toBe(1)
    const inputs = await request("/information/v1/inputs", { headers: signedHeaders })
    expect(inputs.status).toBe(200)
    expect(inputs.body).not.toContain("private-raw-content")
    expect(store.automation.releases()).toEqual([])
    // 真实服务故障必须报告失败，不能返回空配置或泄漏 SQL 细节。
    vi.spyOn(store.automation, "draft").mockImplementationOnce(() => {
      throw new Error("private SQLite failure")
    })
    const failure = await request("/information/v1/configuration", { headers: signedHeaders })
    expect(failure.status).toBe(500)
    expect(JSON.parse(failure.body)).toEqual({ error: "internal_error" })
  })

  it("设置读写要求主站身份，返回模型但不回显密钥", async () => {
    expect(
      (
        await request("/information/api/settings", {
          method: "POST",
          headers: { Host: "local.folo.is", Origin: "http://local.folo.is" },
        })
      ).status,
    ).toBe(401)
    const saved = await request("/information/api/settings", {
      method: "PUT",
      headers: signedHeaders,
      body: { provider: "qianwen", model: "qwen-new", apiKey: "" },
    })
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toEqual({
      provider: "qianwen",
      model: "qwen-new",
      hasApiKey: true,
    })
    expect(saved.body).not.toContain("private-test-key")
    expect(await aiConfig.execution()).toEqual({ apiKey: "private-test-key" })
  })

  it("聊天以 UIMessage SSE 返回正文，失败信息不泄漏上游内容", async () => {
    const run = vi
      .spyOn(chat, "run")
      .mockResolvedValue({ answer: "模型回复", model: "qwen3.8-flash", title: "Test" })
    const result = await request("/information/api/chat", {
      method: "POST",
      headers: signedHeaders,
      body: { messages: [] },
    })
    expect(result.headers["x-vercel-ai-ui-message-stream"]).toBe("v1")
    const events = result.body
      .split("\n\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)))
    expect(events.map((event) => event.type)).toEqual([
      "start",
      "start-step",
      "text-start",
      "text-delta",
      "text-end",
      "data-generated-title",
      "finish-step",
      "finish",
    ])
    expect(events[3].delta).toBe("模型回复")
    expect(result.body).toContain("data: [DONE]")
    run.mockRejectedValue(new Error("secret-upstream-body"))
    const failed = await request("/information/api/chat", {
      method: "POST",
      headers: signedHeaders,
      body: {},
    })
    expect(failed.body).toContain("internal_error")
    expect(failed.body).not.toContain("secret-upstream-body")
  })

  it("浏览器断开 SSE 会取消模型执行", async () => {
    let resolveAbort: () => void
    const aborted = new Promise<void>((resolve) => {
      resolveAbort = resolve
    })
    vi.spyOn(chat, "run").mockImplementation(async (_input, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolveAbort()
            resolve()
          },
          { once: true },
        )
      })
      throw new Error("cancelled")
    })
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/information/api/chat",
        method: "POST",
        headers: signedHeaders,
      },
      (res) => {
        res.once("data", () => res.destroy())
      },
    )
    req.end("{}")
    await aborted
  })
  it("主站凭据核验后返回快照，不泄露凭据和原始正文", async () => {
    const result = await request("/information/api/snapshot", {
      method: "POST",
      headers: signedHeaders,
    })
    expect(result.status).toBe(200)
    expect(authenticate).toHaveBeenCalledWith("valid-one-time-token")
    expect(JSON.parse(result.body)).toMatchObject({
      ownerId: "test-owner",
      items: [{ id: "entry-1" }],
    })
    expect(result.body).not.toMatch(/valid-one-time-token|private-raw-content/)
    expect(result.headers["cache-control"]).toBe("no-store")
    expect(result.headers["set-cookie"]).toBeUndefined()
  })

  it.each([undefined, "http://evil.example", "null"])(
    "缺失或跨域 Origin 不交换凭据：%s",
    async (origin) => {
      const headers: Record<string, string> = {
        Host: "local.folo.is",
        "X-Folo-One-Time-Token": "valid-one-time-token",
      }
      if (origin) headers.Origin = origin
      expect((await request("/information/api/snapshot", { method: "POST", headers })).status).toBe(
        403,
      )
      expect(authenticate).not.toHaveBeenCalled()
    },
  )

  it("拒绝未登录、过期凭据以及旧 Cookie", async () => {
    const headers = {
      Host: "local.folo.is",
      Origin: "http://local.folo.is",
      Cookie: `folo_information=${store.issueAccess("session")}`,
    }
    expect((await request("/information/api/snapshot", { method: "POST", headers })).status).toBe(
      401,
    )
    expect(
      (
        await request("/information/api/snapshot", {
          method: "POST",
          headers: { ...headers, "X-Folo-One-Time-Token": "expired" },
        })
      ).status,
    ).toBe(401)
    expect((await request("/information/api/snapshot", { headers })).status).toBe(405)
    expect((await request("/information/connect?code=old")).status).toBe(410)
  })

  it("账号不符时不返回原账号数据", async () => {
    authenticate.mockRejectedValueOnce(new WebAuthError(403, "account_mismatch"))
    const result = await request("/information/api/snapshot", {
      method: "POST",
      headers: signedHeaders,
    })
    expect(result.status).toBe(403)
    expect(result.body).toBe(JSON.stringify({ error: "account_mismatch" }))
    expect(result.body).not.toContain("test-owner")
  })

  it("跨站 Host、HEAD 和超长凭据不触发授权交换", async () => {
    expect(
      (
        await request("/information/api/snapshot", {
          method: "POST",
          headers: { ...signedHeaders, Host: "evil.example" },
        })
      ).status,
    ).toBe(403)
    expect(
      (await request("/information/api/snapshot", { method: "HEAD", headers: signedHeaders }))
        .status,
    ).toBe(405)
    expect(
      (
        await request("/information/api/snapshot", {
          method: "POST",
          headers: { ...signedHeaders, "X-Folo-One-Time-Token": "x".repeat(4097) },
        })
      ).status,
    ).toBe(401)
    expect(authenticate).not.toHaveBeenCalled()
  })

  it("serves production assets below the information prefix without escaping the build", async () => {
    expect(
      (await request("/information-static/assets/app.js", { headers: { Host: "local.folo.is" } }))
        .body,
    ).toContain("Information")
    const response = await request("/information-static/linked.txt", {
      headers: { Host: "local.folo.is" },
    })
    expect(response.status).toBe(404)
    expect(response.body).not.toContain("outside-build-secret")
  })

  it.each([
    "/../private.txt",
    "/%2e%2e%2fprivate.txt",
    "/assets/%2e%2e%2f%2e%2e%2fprivate.txt",
    "/linked.txt",
    "/%ZZ",
  ])("rejects unsafe static path %s", async (path) => {
    const response = await request(path)
    expect(response.status).toBe(404)
    expect(response.body).not.toContain("outside-build-secret")
  })

  it("serves production HTML and assets with correct GET and HEAD behavior", async () => {
    await expect(verifyWebBuild(webRoot)).resolves.toBeUndefined()
    const response = await request("/information")
    expect(response.status).toBe(200)
    expect(response.body).toBe(productionHtml)
    expect(response.body).not.toContain("/@vite/client")
    expect(response.headers["content-type"]).toContain("text/html")
    expect((await request("/assets/app.js")).headers["content-type"]).toContain("javascript")
    const head = await request("/information", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.body).toBe("")
    expect((await request("/information", { method: "POST" })).status).toBe(405)
    expect((await request("/information/api/missing")).status).toBe(404)
    expect((await request("/")).headers.location).toBe("/information")
  })

  it("rejects a development HTML entry or missing module entry", async () => {
    await writeFile(join(webRoot, "index.html"), '<script src="/@vite/client"></script>')
    await expect(verifyWebBuild(webRoot)).rejects.toThrow("production_web_build_required")
    await writeFile(join(webRoot, "index.html"), "<html>Empty</html>")
    await expect(verifyWebBuild(webRoot)).rejects.toThrow("production_web_build_required")
  })
})

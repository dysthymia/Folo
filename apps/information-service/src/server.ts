import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:http"

import { isLocalInformationRead } from "@follow/information-core"
import { extname, join, resolve, sep } from "pathe"
import { z, ZodError } from "zod"

import type { AIConfigStore } from "./ai-config"
import { AIConfigError } from "./ai-config"
import { articleRecordUrlKey } from "./article-records-journal"
import { automationApi } from "./automation-api"
import { AutomationError } from "./automation-store"
import type { FoloChat } from "./chat"
import { ChatInputError } from "./chat"
import { contentTagRefsSchema } from "./content-tags"
import { ExportStoreError } from "./export-store"
import { ExternalApiError } from "./external-api"
import { ExternalConfigError } from "./external-config"
import { FoloReadError } from "./folo"
import { LocalReadSessionError, LocalReadSessions } from "./local-read-session"
import { NotionExportError } from "./notion-export"
import { processingApi, processingEntryResults } from "./processing-api"
import { EventRegistryError } from "./processing-event-registry"
import { ProcessingFeedbackError } from "./processing-feedback"
import { ProcessingReadingError } from "./processing-reading-store"
import { ProcessingScheduleError } from "./processing-schedule"
import type { ProcessingTrial } from "./processing-trial"
import { ProcessingTrialError } from "./processing-trial"
import { ResearchSelectionError } from "./research-selection"
import { errorCode } from "./service"
import type { Store } from "./store"
import { StoryStoreError } from "./story-store"
import { SubscriptionTagError } from "./subscription-tags"
import { WebAuthError } from "./web-auth"
import { XConfigError } from "./x-config"
import { XQueryError } from "./x-query-store"

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
}

// 对应桌面 Vite 的 [name]-[hash].js 和 [name].[hash:6][extname] 两种产物命名。
const viteAssetFingerprint =
  /^(?:assets|vendor)\/.+(?:-([\w-]{8})\.js|\.([\w-]{6})\.(?:css|woff2?|wasm))$/

function json(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
  response.end(JSON.stringify(body))
}

export function createInformationServer(
  store: Store,
  webRoot: string,
  port: number,
  publicOrigin: string,
  authenticate: (token: string) => Promise<void>,
  ai?: { config: AIConfigStore; chat: FoloChat; signal?: AbortSignal; trial?: ProcessingTrial },
  mainWebRoot?: string,
  externalHandlers: Array<{
    handle(
      method: string,
      path: string,
      body: unknown,
      signal?: AbortSignal,
    ): Promise<object | undefined>
  }> = [],
) {
  const publicUrl = new URL(publicOrigin)
  // 只接受配置的站点与本机诊断地址，不放宽为任意 Host 或跨域请求。
  const hosts = new Set([publicUrl.host, `127.0.0.1:${port}`, `localhost:${port}`])
  const localReadSessions = new LocalReadSessions(() => store.ownerId)
  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (!hosts.has(request.headers.host ?? ""))
      return json(response, 403, { error: "invalid_host" })
    const origin =
      request.headers.host === publicUrl.host ? publicUrl.origin : `http://${request.headers.host}`
    if (request.headers.origin && request.headers.origin !== origin)
      return json(response, 403, { error: "invalid_origin" })
    const url = new URL(request.url ?? "/", origin)
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Referrer-Policy", "no-referrer")
    // 统一发布号供旧标签页核验；版本不符时在鉴权或写入之前拒绝请求。
    const releaseId = process.env.FOLO_INFORMATION_RELEASE_ID
    if (releaseId) {
      response.setHeader("X-Folo-Local-Release", releaseId)
      const clientRelease = request.headers["x-folo-local-release"]
      if (clientRelease !== undefined && clientRelease !== releaseId)
        return json(response, 409, { error: "local_release_mismatch" })
    }
    if (
      url.pathname === "/information/api/local-read-session" ||
      url.pathname === "/information/api/local-read-session/revoke"
    ) {
      // 本机同源页面建立只读工作区会话，不传递官方 Token，也不连接 Folo 官方服务。
      const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        request.socket.remoteAddress ?? "",
      )
      if (!loopback || request.headers.origin !== origin)
        return json(response, 403, { error: "invalid_origin" })
      if (request.method !== "POST") return json(response, 405, { error: "method_not_allowed" })
      try {
        if (url.pathname.endsWith("/revoke")) {
          localReadSessions.revoke(request.headers["x-folo-local-read-token"])
          return json(response, 200, { revoked: true })
        }
        const input = z
          .object({ ownerId: z.string().min(1).max(300).nullable() })
          .strict()
          .parse(await readJson(request, 8192))
        return json(response, 200, localReadSessions.issue(input.ownerId))
      } catch (error) {
        return error instanceof LocalReadSessionError
          ? json(response, error.status, { error: error.code })
          : json(response, 400, { error: "invalid_request" })
      }
    }
    if (url.pathname === "/information/connect") {
      // 旧的本地连接票据不再授予数据访问权，已有主站登录即可打开页面。
      return json(response, 410, { error: "use_folo_login" })
    }
    const automation = url.pathname.startsWith("/information/v1/")
    const localApiRead = /^\/information\/api\/(?:snapshot|settings)$/u.test(url.pathname)
    const readHeader = request.headers["x-folo-read"]
    // HTTP 站点的浏览器 GET 缺少 Origin/Fetch Metadata；使用带 Origin 的空 POST 承载只读操作。
    // 该标记只选择 GET 分支；本地与官方会话均由后续独立核验，不能任意覆盖写操作。
    const readPost = (automation || localApiRead) && request.method === "POST" && readHeader === "1"
    if (
      readHeader !== undefined &&
      (!readPost ||
        request.headers["transfer-encoding"] !== undefined ||
        (request.headers["content-length"] !== undefined &&
          request.headers["content-length"] !== "0"))
    )
      return json(response, 400, { error: "invalid_read_request" })
    if (
      automation ||
      ["snapshot", "settings", "chat"].some((name) => url.pathname === `/information/api/${name}`)
    ) {
      const settings = url.pathname.endsWith("/settings")
      const localToken = request.headers["x-folo-local-read-token"]
      const localRead = localToken !== undefined
      const method = readPost ? "GET" : request.method!
      if (
        automation
          ? !["GET", "POST", "PUT", "DELETE"].includes(request.method ?? "")
          : !readPost &&
            !(localRead && localApiRead && request.method === "GET") &&
            request.method !== "POST" &&
            !(settings && request.method === "PUT")
      )
        return json(response, 405, { error: "method_not_allowed" })
      // 所有请求先核验同源；纯本地读取使用限定工作区的只读会话，写入仍核验官方凭据。
      // 浏览器的同源 GET 不发送 Origin，改用浏览器生成的 Fetch Metadata；写操作仍要求 Origin。
      const sameOriginRead =
        request.method === "GET" &&
        !request.headers.origin &&
        request.headers["sec-fetch-site"] === "same-origin"
      if (request.headers.origin !== origin && !sameOriginRead)
        return json(response, 403, { error: "invalid_origin" })
      let localBody: unknown
      if (localRead) {
        try {
          localReadSessions.verify(localToken)
          if (method !== "GET") localBody = await readJson(request, 1024 * 1024)
          if (!isLocalInformationRead(method, url.pathname, localBody))
            return json(response, 403, { error: "local_read_only" })
        } catch (error) {
          return error instanceof LocalReadSessionError
            ? json(response, error.status, { error: error.code })
            : json(response, 400, { error: "invalid_request" })
        }
      } else {
        const token = request.headers["x-folo-one-time-token"]
        if (typeof token !== "string" || !token || token.length > 4096)
          return json(response, 401, { error: "authorization" })
        try {
          await authenticate(token)
        } catch (error) {
          return error instanceof WebAuthError
            ? json(response, error.status, { error: error.code })
            : json(response, 502, { error: "upstream" })
        }
      }
      if (automation) {
        try {
          const body =
            method === "GET"
              ? undefined
              : localRead
                ? localBody
                : await readJson(request, 1024 * 1024)
          // 外接服务复用同一登录与同源校验，只有对应的显式操作才触发网络请求。
          const path = url.pathname.slice("/information/v1".length)
          // 支持版本的客户端才收到条件响应；旧版继续读原有角色或完整发布结构。
          if (
            method === "GET" &&
            (path === "/processing/content-stories/publications" ||
              path === "/processing/content-dedupe/roles")
          ) {
            const query = path.endsWith("/publications")
              ? JSON.parse(url.searchParams.get("query") ?? "{}")
              : undefined
            return json(
              response,
              200,
              processingApi(
                store,
                method,
                path,
                query,
                url.searchParams.get("version") ?? undefined,
              )!,
            )
          }
          // GET 查询参数只传给对应的只读入口，恢复原文仍走正常写入认证。
          if (
            method === "GET" &&
            (/^\/processing\/content-stories\/cts_[a-f0-9]+$/.test(path) ||
              /^\/processing\/content-roundups\/ctr_[a-f0-9]+$/.test(path))
          ) {
            const input = {
              revision: url.searchParams.has("revision")
                ? Number(url.searchParams.get("revision"))
                : undefined,
            }
            return json(response, 200, await automationApi(store, method, path, input))
          }
          if (path === "/processing/content-stories" && method === "GET") {
            // 批量状态读取不排队、不触发模型；综述只由独立后台通道自动推进。
            const refs = contentTagRefsSchema.parse(
              JSON.parse(url.searchParams.get("entries") ?? "[]"),
            )
            return json(response, 200, { entries: store.contentStories.query(refs) })
          }
          if (path === "/processing/article-records" && method === "GET") {
            // 只接受单项检索，拒绝整库枚举、认证链接和跨来源混读。
            const query = z
              .object({
                id: z.string().trim().min(1).max(300).optional(),
                sourceKey: z.string().trim().min(1).max(300).optional(),
                url: z
                  .string()
                  .max(4096)
                  .refine((url) => !!articleRecordUrlKey(url))
                  .optional(),
              })
              .strict()
              .refine((v) => Boolean(v.id) !== Boolean(v.url))
              .parse(Object.fromEntries(url.searchParams))
            return json(response, 200, await store.articleRecords.search(store.ownerId, query))
          }
          if (path === "/processing/content-tags" && method === "GET") {
            // 只读票据只能查状态，排队调用模型的POST仍要求正常登录认证。
            const refs = contentTagRefsSchema.parse(
              JSON.parse(url.searchParams.get("entries") ?? "[]"),
            )
            return json(response, 200, { entries: store.contentTags.query(refs) })
          }
          // 条件读取沿用相同认证与只读权限；版本参数只用于跳过没有变化的结果传输。
          if (path === "/processing/entry-results" && method === "GET") {
            const rawEntries = url.searchParams.get("entries")
            const entryIds =
              rawEntries === null
                ? undefined
                : z.array(z.string().min(1).max(300)).max(100).parse(JSON.parse(rawEntries))
            return json(
              response,
              200,
              processingEntryResults(store, url.searchParams.get("version") ?? undefined, entryIds),
            )
          }
          // 收藏的本地分页直接读缓存，不能借由原生同步处理器偷偷触发官方抓取。
          if (localRead && path === "/processing/generated-feed/items")
            return json(response, 200, await automationApi(store, method, path, body))
          if (path === "/rules/trial" && method === "POST") {
            if (!ai?.trial) return json(response, 503, { error: "ai_not_configured" })
            const controller = new AbortController()
            const abort = () => controller.abort()
            response.once("close", abort)
            ai.signal?.addEventListener("abort", abort, { once: true })
            if (ai.signal?.aborted) abort()
            try {
              return json(response, 200, await ai.trial.run(body, controller.signal))
            } finally {
              response.removeListener("close", abort)
              ai.signal?.removeEventListener("abort", abort)
            }
          }
          // 长时间的一次性研究随请求断开或服务退出取消，防止旧账号结果晚发布。
          const controller = new AbortController()
          const abort = () => controller.abort()
          response.once("close", abort)
          ai?.signal?.addEventListener("abort", abort, { once: true })
          if (ai?.signal?.aborted) abort()
          try {
            for (const handler of externalHandlers) {
              const result = await handler.handle(method, path, body, controller.signal)
              if (result !== undefined) return json(response, 200, result)
            }
          } finally {
            response.removeListener("close", abort)
            ai?.signal?.removeEventListener("abort", abort)
          }
          const writeRule =
            ((method === "PUT" || method === "DELETE") &&
              /^\/rules\/[^/]+\/activate$/.test(path)) ||
            (method === "POST" &&
              ["/rules/activate-batch", "/rules/reorder-active", "/rules/upgrade"].includes(path))
          const result = writeRule
            ? await store.automation.waitForRuleWrite(() =>
                automationApi(store, method, path, body),
              )
            : await automationApi(store, method, path, body)
          return json(response, 200, result)
        } catch (error) {
          if (error instanceof WebAuthError)
            return json(response, error.status, { error: error.code })
          if (error instanceof FoloReadError)
            return json(response, error.code === "unauthorized" ? 401 : 502, { error: error.code })
          if (error instanceof AIConfigError) return json(response, 400, { error: error.code })
          if (error instanceof ResearchSelectionError)
            return json(
              response,
              ["stale_selection", "owner_changed"].includes(error.code)
                ? 409
                : error.code === "invalid_target"
                  ? 404
                  : 400,
              { error: error.code },
            )
          if (error instanceof ProcessingTrialError)
            return json(
              response,
              error.code === "stale_target" || error.code === "trial_busy" ? 409 : 400,
              { error: error.code },
            )
          if (error instanceof ProcessingFeedbackError || error instanceof ProcessingReadingError)
            return json(response, error.code === "stale_target" ? 409 : 400, { error: error.code })
          if (error instanceof XConfigError || error instanceof XQueryError)
            return json(response, error.code === "not_found" ? 404 : 400, { error: error.code })
          if (
            error instanceof ExternalApiError ||
            error instanceof ExternalConfigError ||
            error instanceof ExportStoreError ||
            error instanceof NotionExportError
          )
            return json(response, error.code === "export_not_found" ? 404 : 400, {
              error: error.code,
            })
          if (error instanceof EventRegistryError)
            return json(
              response,
              error.code === "revision_conflict"
                ? 409
                : error.code === "invalid_target"
                  ? 404
                  : 403,
              { error: error.code },
            )
          if (error instanceof ProcessingScheduleError || error instanceof StoryStoreError)
            return json(response, error.code === "revision_conflict" ? 409 : 400, {
              error: error.code,
            })
          if (error instanceof Error && error.message === "article_record_lookup_busy")
            return json(response, 429, { error: "article_record_lookup_busy" })
          if (error instanceof SubscriptionTagError)
            return json(
              response,
              error.code === "revision_conflict" || error.code === "tag_referenced" ? 409 : 400,
              { error: error.code, ruleIds: error.ruleIds },
            )
          // 数据库等内部故障不能伪装成用户填错参数，也不返回底层错误正文。
          if (
            !(error instanceof AutomationError) &&
            !(error instanceof ZodError) &&
            !(error instanceof SyntaxError) &&
            !(error instanceof Error && error.message === "request_too_large")
          )
            return json(response, 500, { error: "internal_error" })
          const status =
            error instanceof AutomationError &&
            [
              "revision_conflict",
              "legacy_scope_migration_required",
              "legacy_scope_upgrade_blocked",
            ].includes(error.code)
              ? 409
              : error instanceof AutomationError && error.code === "invalid_target"
                ? 404
                : 400
          return json(response, status, {
            error: error instanceof AutomationError ? error.code : "invalid_request",
          })
        }
      }
      if (url.pathname.endsWith("/snapshot")) return json(response, 200, store.snapshot())
      if (!ai) return json(response, 503, { error: "ai_not_configured" })
      try {
        if (settings) {
          const result =
            request.method === "PUT"
              ? await ai.config.save(await readJson(request, 8192))
              : await ai.config.publicSettings()
          return json(response, 200, result)
        }
        const body = await readJson(request, 1024 * 1024)
        const controller = new AbortController()
        const abort = () => controller.abort()
        response.once("close", abort)
        ai.signal?.addEventListener("abort", abort, { once: true })
        if (ai.signal?.aborted || response.destroyed) abort()
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "X-Vercel-AI-UI-Message-Stream": "v1",
          "X-Accel-Buffering": "no",
        })
        const emit = (event: object) => {
          if (!response.destroyed) response.write(`data: ${JSON.stringify(event)}\n\n`)
        }
        // CLI 校验最终 JSON 后再发送正文；开始事件保留等待状态，断开连接会取消 CLI。
        const messageId = randomUUID()
        emit({ type: "start", messageId })
        emit({ type: "start-step" })
        const heartbeat = setInterval(() => {
          if (!response.destroyed) response.write(": waiting\n\n")
        }, 15000)
        try {
          const answer = await ai.chat.run(body, controller.signal)
          emit({ type: "text-start", id: messageId })
          emit({ type: "text-delta", id: messageId, delta: answer.answer })
          emit({ type: "text-end", id: messageId })
          emit({ type: "data-generated-title", data: answer.title })
          emit({ type: "finish-step" })
          emit({ type: "finish", finishReason: "stop", messageMetadata: { model: answer.model } })
        } catch (error) {
          // 上游日志与原始错误不进入 SSE，避免携带文章或认证内容。
          emit({
            type: "error",
            errorText: error instanceof ChatInputError ? error.code : errorCode(error),
          })
        } finally {
          clearInterval(heartbeat)
          response.removeListener("close", abort)
          ai.signal?.removeEventListener("abort", abort)
          if (!response.destroyed) response.end("data: [DONE]\n\n")
        }
        return
      } catch (error) {
        return json(response, 400, {
          error: error instanceof AIConfigError ? error.code : "invalid_request",
        })
      }
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(response, 405, { error: "method_not_allowed" })
    if (url.pathname.startsWith("/information/api/"))
      return json(response, 404, { error: "not_found" })
    if (url.pathname === "/" && !mainWebRoot) {
      response.writeHead(302, { Location: "/information" })
      response.end()
      return
    }
    const informationPage =
      ["/information", "/information/"].includes(url.pathname) ||
      url.pathname.startsWith("/information-static/")
    const root = await realpath(!informationPage && mainWebRoot ? mainWebRoot : webRoot)
    // 独立资源前缀使生产页面与主站现有资源共存于同一个域名。
    const staticPath = url.pathname.startsWith("/information-static/")
      ? url.pathname.slice("/information-static/".length)
      : url.pathname
    const relative = ["/information", "/information/"].includes(url.pathname)
      ? "index.html"
      : decodeURIComponent(staticPath).replace(/^\/+/, "")
    const target = resolve(root, relative)
    let file: string
    try {
      file = await realpath(target)
    } catch (error) {
      // 主站的客户端路由回到生产入口，缺失的静态资源仍保持 404。
      if (
        !informationPage &&
        mainWebRoot &&
        !extname(relative) &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      )
        file = await realpath(join(root, "index.html"))
      else throw error
    }
    if (!informationPage && mainWebRoot && relative === "")
      file = await realpath(join(root, "index.html"))
    // 静态路径和符号链接都必须留在生产构建目录内。
    if (!file.startsWith(root + sep) || !(await stat(file)).isFile())
      return json(response, 404, { error: "not_found" })
    // 内容变化会产生新资源 URL；入口 HTML、Service Worker 和无指纹文件仍须获取最新版本。
    const match = file === target ? viteAssetFingerprint.exec(relative) : null
    const fingerprint = match?.[1] ?? match?.[2]
    if (fingerprint) {
      const tag = `"${fingerprint}"`
      response.setHeader("Cache-Control", "public, max-age=31536000, immutable")
      response.setHeader("ETag", `W/${tag}`)
      const validators = request.headers["if-none-match"]?.split(",")
      if (validators?.some((value) => ["*", tag, `W/${tag}`].includes(value.trim()))) {
        response.writeHead(304)
        response.end()
        return
      }
    } else {
      response.setHeader("Cache-Control", "no-store")
    }
    response.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" })
    if (request.method === "HEAD") response.end()
    else createReadStream(file).pipe(response)
  }
  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) json(response, 404, { error: "not_found_or_web_build_missing" })
      else response.end()
    })
  })
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  // 设置和聊天都限制请求大小，超限时不把未校验正文交给 CLI。
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error("request_too_large")
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export async function verifyWebBuild(webRoot: string) {
  const index = await readFile(join(webRoot, "index.html"), "utf8")
  if (index.includes("/@vite/client") || !index.includes("<script"))
    throw new Error("production_web_build_required")
}

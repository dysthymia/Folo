import { execFile } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { parseArgs } from "node:util"

import { join, resolve } from "pathe"

import { AIConfigStore } from "./ai-config"
import { aiReasoningEffort } from "./ai-reasoning"
import { FoloChat } from "./chat"
import { runContentDedupeWorker } from "./content-dedupe-worker"
import { xPostId } from "./content-identity"
import { ContentModelBackoff } from "./content-model-backoff"
import { ContentReadSync } from "./content-original-reads"
import { CONTENT_STORY_CONCURRENCY } from "./content-stories"
import { runContentStoryWorker } from "./content-stories-worker"
import { runContentTagWorker } from "./content-tags-worker"
import { ContentUnreadPrefetch } from "./content-unread-prefetch"
import { externalApi } from "./external-api"
import { FoloReader } from "./folo"
import {
  existingHiddenReadIds,
  hiddenReadEligibility,
  scanRecentHiddenReads,
} from "./hidden-read-rules"
import { syncNewHiddenReads } from "./hidden-read-sync"
import { isLegacyWorker, serveLegacyWorker, startLegacyWorker } from "./legacy-worker-lane"
import { nativeReaderApi } from "./native-reader-api"
import { diagnosticsApi } from "./processing-diagnostics"
import { refreshSourceSnapshot } from "./processing-source-sync"
import { ProcessingTrial } from "./processing-trial"
import { runProcessingWorker } from "./processing-worker"
import { ResearchSelectionService } from "./research-selection"
import { createInformationServer, verifyWebBuild } from "./server"
import { errorCode, InformationService, readCredential } from "./service"
import { installWorkerSqliteDiagnostics, sqliteFailure } from "./sqlite-diagnostics"
import { sqliteBusyCode } from "./sqlite-write"
import { Store } from "./store"
import { createWebAuthenticator } from "./web-auth"
import {
  runWorkerLoop,
  serviceRoles,
  tryLockRoleProjection,
  workerReleaseChanged,
} from "./worker-lifecycle"
import { createXApi } from "./x-api"
import { createXSearchClient } from "./x-client"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "string" },
    entry: { type: "string" },
    model: { type: "string" },
    limit: { type: "string" },
    pages: { type: "string" },
    job: { type: "string" },
  },
})
const dataDir = resolve(
  process.env.FOLO_INFORMATION_DATA_DIR ?? join(homedir(), ".local/share/folo-information-p0"),
)
const webRoot = resolve(process.env.FOLO_INFORMATION_WEB_ROOT ?? "../desktop/out/information-web")
const mainWebRoot = process.env.FOLO_INFORMATION_MAIN_WEB_ROOT
const configPath = process.env.FOLO_INFORMATION_CLI_CONFIG ?? join(homedir(), ".folo/config.json")
const port = Number(process.env.FOLO_INFORMATION_PORT ?? 2240)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("invalid_port")
// 浏览器始终使用站点域名，监听端口只作为本机反向代理的内部目标。
const publicOrigin = new URL(process.env.FOLO_INFORMATION_PUBLIC_ORIGIN ?? "http://local.folo.is")
  .origin
if (!/^https?:\/\//.test(publicOrigin)) throw new Error("invalid_public_origin")
const command = positionals[0] ?? "status"
if (serviceRoles(command).worker) installWorkerSqliteDiagnostics()
let releaseProjectionLock: (() => void) | undefined
if (command === "rebuild-projections" && positionals[1] === "roles") {
  // 在打开业务库前排除另一重建进程，避免网页和 worker 重复扫描。
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  releaseProjectionLock = tryLockRoleProjection(join(dataDir, "role-projection.lock.sqlite"))
  if (!releaseProjectionLock) process.exit(0)
}
const store = new Store(join(dataDir, "information.sqlite"))
const webCredentialPath = join(dataDir, "web-credential.json")
const aiConfig = new AIConfigStore(join(dataDir, "ai-config.json"))
const reader = async () =>
  new FoloReader(
    await readCredential(existsSync(webCredentialPath) ? webCredentialPath : configPath),
  )
const service = new InformationService({
  store,
  aiConfig,
  runtimeDir: join(dataDir, "runtime"),
  // 主站登录更新后台凭据后优先使用；只有尚未接入时兼容原 CLI 凭据。
  reader,
})
const print = (value: object) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)

function workerLock() {
  const path = join(dataDir, "worker.lock")
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8"))
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid_worker_lock")
    let alive = true
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") alive = false
    }
    if (alive) throw new Error("worker_already_running")
    unlinkSync(path)
  }
  // 单个 worker 拥有恢复和模型调度权；CLI 只写入队列，不抢正在执行的任务。
  const fd = openSync(path, "wx", 0o600)
  writeFileSync(fd, String(process.pid))
  closeSync(fd)
  return () => unlinkSync(path)
}

const runLegacyJob = async (signal: AbortSignal) => {
  const job = store.nextJob()
  if (job) {
    await service.run(job, signal)
    print({ jobId: job.id, status: job.status, error: job.error })
  }
}
const runLegacyProcessing = async (signal: AbortSignal) => {
  const processing = await runProcessingWorker(
    {
      store,
      aiConfig,
      reader,
      runtimeDir: join(dataDir, "runtime"),
      // 单次命令没有下一轮，仍把写锁超时交给调用方。
      reportScheduleBusy:
        command === "run-once"
          ? undefined
          : (event) => print({ legacyScheduleBusy: { at: new Date().toISOString(), ...event } }),
    },
    signal,
  )
  if (processing) {
    // 单次命令按依赖顺序提交；常驻执行沿用已有的投影子进程。
    if (command === "run-once" || !/\.(?:mjs|js)$/u.test(process.argv[1] ?? ""))
      print({ roles: store.reading.rebuildRoleProjection() })
    else store.reading.requestRoleProjectionRefresh()
    print({ processing })
  }
}

async function main() {
  if (isLegacyWorker()) {
    print({ legacyWorker: "ready" })
    await serveLegacyWorker({ job: runLegacyJob, processing: runLegacyProcessing })
  } else if (command === "sync") {
    const { sources } = await service.sync()
    print({ ownerId: store.ownerId, sources })
  } else if (command === "scan" || command === "process") {
    if (!values.source) throw new Error("source_required")
    if (command === "process" && !values.entry) throw new Error("entry_required")
    // 新任务记录后台选定的模型；显式 --model 只覆盖这一条任务。
    const config = command === "process" ? await aiConfig.read() : null
    const limit = Number(values.limit ?? 5)
    const pages = Number(values.pages ?? 3)
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(pages) ||
      pages < 1 ||
      pages > 100
    )
      throw new Error("invalid_budget")
    print(
      store.enqueue({
        kind: command,
        sourceKey: values.source,
        itemId: values.entry,
        model: values.model ?? config?.model,
        provider: config?.provider,
        reasoningEffort: config ? aiReasoningEffort(config) : undefined,
        ...(config?.provider === "openai-compatible" ? { baseUrl: config.baseUrl } : {}),
        limit,
        pages,
      }),
    )
  } else if (command === "resume") {
    const job = values.job ? store.job(values.job) : null
    if (!job || job.kind !== "scan" || job.status === "running" || job.coverage === "end")
      throw new Error("scan_not_resumable")
    job.status = "queued"
    job.error = null
    store.saveJob(job)
    print(job)
  } else if (command === "members") {
    const { reader, sources } = await service.sync()
    const source = sources.find(
      (candidate) => candidate.key === values.source && candidate.kind === "list",
    )
    if (!source) throw new Error("list_source_required")
    print(await reader.listMembers(source.id))
  } else if (command === "connect") {
    // 兼容旧命令入口，但不再创建另一套浏览器授权。
    await new Promise<void>((resolveOpen, reject) =>
      execFile("open", [`${publicOrigin}/information`], (error) =>
        error ? reject(error) : resolveOpen(),
      ),
    )
    print({ opened: true })
  } else if (command === "items") {
    // 仅输出可选择条目的元数据，便于从扫描结果显式发起单篇处理。
    print({ items: store.snapshot().items })
  } else if (command === "status") {
    const snapshot = store.snapshot()
    print({
      ownerId: snapshot.ownerId,
      sources: snapshot.sources.length,
      itemsShown: snapshot.items.length,
      resultsShown: snapshot.results.length,
      jobs: snapshot.jobs,
    })
  } else if (command === "rebuild-projections") {
    // 自动刷新只重建角色；手动查看整条时间线时附带当前角标，历史状态摘要单独回填。
    const target = positionals[1] ?? "timeline"
    if (target === "status") {
      print({ status: store.automation.rebuildDecisionStatusSummaries() })
    } else if (target === "timeline" || target === "roles") {
      print({ roles: store.reading.rebuildRoleProjection() })
      if (target === "timeline") print({ generatedStats: store.reading.generatedStats() })
    } else throw new Error("unknown_command")
  } else if (["serve", "serve-web", "worker", "run-once"].includes(command)) {
    const roles = serviceRoles(command)
    if (roles.web) {
      await verifyWebBuild(webRoot)
      if (mainWebRoot) await verifyWebBuild(mainWebRoot)
    }
    const unlock = roles.worker ? workerLock() : () => {}
    const controller = new AbortController()
    const stop = () => controller.abort()
    process.once("SIGTERM", stop)
    process.once("SIGINT", stop)
    const server = roles.web
      ? createInformationServer(
          store,
          webRoot,
          port,
          publicOrigin,
          createWebAuthenticator(store, webCredentialPath),
          {
            config: aiConfig,
            chat: new FoloChat({ store, aiConfig, reader, runtimeDir: join(dataDir, "runtime") }),
            trial: new ProcessingTrial({ store, aiConfig, runtimeDir: join(dataDir, "runtime") }),
            signal: controller.signal,
          },
          mainWebRoot,
          [
            nativeReaderApi({ store, getReader: reader, aiConfig }),
            // 手工历史选材使用独立研究记录，不进入日常调度或改变原文读态。
            new ResearchSelectionService({
              store,
              aiConfig,
              runtimeDir: join(dataDir, "runtime"),
              getReader: reader,
              signal: controller.signal,
            }),
            externalApi({ store, configPath: join(dataDir, "external-config.json") }),
            diagnosticsApi(store, join(dataDir, "runtime", "codex-usage.jsonl")),
            createXApi({
              configPath: join(dataDir, "x-config.json"),
              queries: store.xQueries,
              client: (config) =>
                createXSearchClient({ bearerToken: config.bearerToken!, access: config.access }),
              saveEntry: (entry) => store.saveEntry(entry),
              subscribedFoloSource: (postId) => {
                // 按已保存的原帖链接身份关联，正文提及 X 或相似标题都不算同一帖子。
                return (
                  store.automation.inputLinks().find((input) => {
                    return (
                      !input.sourceKey.startsWith("x/search/") && xPostId(input.body) === postId
                    )
                  })?.sourceKey ?? null
                )
              },
            }),
          ],
        )
      : null
    let legacy: ReturnType<typeof startLegacyWorker> | undefined
    try {
      if (server)
        await new Promise<void>((resolveListen, reject) => {
          server.once("error", reject)
          server.listen(port, "127.0.0.1", resolveListen)
        })
      print({ command, ...(server ? { url: `${publicOrigin}/information` } : {}) })
      if (roles.worker) {
        const originalReads = new ContentReadSync(
          store.contentTags.originalReads,
          () => store.ownerId,
          reader,
        )
        const unreadPrefetch = new ContentUnreadPrefetch(store, reader, (timing) =>
          print({ unreadPrefetchTiming: timing }),
        )
        const modelBackoff = new ContentModelBackoff((status, delayMs) =>
          print({ contentModelBackoff: { at: new Date().toISOString(), status, delayMs } }),
        )
        let contentTagWaveRunning = false
        let contentDedupeBatchRunning = false
        let nextRuleSourceRefresh = 0
        let ruleSourcesReady = false
        let ruleSourceRefreshRunning = false
        let nextContentStoryPlan = 0
        let nextHiddenReadCheck = 0
        let nextRecentHiddenScan = 0
        const activateHiddenReads = () => {
          const owner = store.ownerId
          if (!owner) return false
          if (store.hiddenRead.isActive(owner)) return true
          const activated = store.hiddenRead.activate(owner, () => existingHiddenReadIds(store))
          if (activated) print({ hiddenRead: activated })
          return !!activated
        }
        const reportDbDeferral = (lane: string, error: unknown) => {
          const sqliteErrcode = sqliteBusyCode(error)
          if (!sqliteErrcode || roles.once) return false
          print({
            workerDbDeferred: {
              at: new Date().toISOString(),
              lane,
              sqliteErrcode,
              sql: sqliteFailure(error),
            },
          })
          return true
        }
        await runWorkerLoop({
          signal: controller.signal,
          once: roles.once,
          recover: () => {
            store.recover()
            store.processingState.recover()
            activateHiddenReads()
            // 先完成状态恢复，再给独立线程打开业务库。旧调度的同步读库不占模型事件循环。
            if (!roles.once) legacy = startLegacyWorker(new URL(import.meta.url))
          },
          runJob: (signal) => legacy?.run("job", signal) ?? runLegacyJob(signal),
          runProcessing: (signal) =>
            legacy?.run("processing", signal) ?? runLegacyProcessing(signal),
          onLaneError: (lane, error) =>
            print({
              workerLaneFailure: {
                at: new Date().toISOString(),
                lane,
                error: errorCode(error),
                sql: sqliteFailure(error),
              },
            }),
          // 只允许能在下一轮重做的入口推迟。远端调用及结算由各自通道保护。
          deferLaneError: (lane, error) =>
            ["prefetchUnread", "planStories", "scanHiddenReads", "syncOriginalReads"].includes(
              lane,
            ) && reportDbDeferral(lane, error),
          // 三个后台通道独立推进，模型请求统一受同一runtime的五槽位限制。
          lanes: [
            // 独立拉取官方读态，用户在其他设备阅读以及暂停规则期间的变化都能跟上。
            async function syncOriginalReads(signal) {
              const result = await originalReads.run(signal)
              if (result?.changed) print({ originalReads: result })
            },
            async function prefetchUnread(signal) {
              // 只有新规则时旧执行器会跳过同步；这里独立定期更新订阅的隐藏状态。
              if (Date.now() >= nextRuleSourceRefresh) {
                if (!store.ownerId || !store.schedule.snapshot().config?.enabled) return
                ruleSourceRefreshRunning = true
                try {
                  const current = await refreshSourceSnapshot(store, reader, signal)
                  ruleSourcesReady =
                    current.snapshot === "fresh" ||
                    current.sources.every(
                      (source) =>
                        source.kind === "x_search" || typeof source.hideFromTimeline === "boolean",
                    )
                  nextRuleSourceRefresh =
                    Date.now() + (current.snapshot === "fresh" ? 5 * 60_000 : 60_000)
                } finally {
                  ruleSourceRefreshRunning = false
                }
              }
              // 升级前的订阅快照缺少隐藏状态，刷新成功后再领取模型任务。
              if (!ruleSourcesReady) return
              const prefetched = await unreadPrefetch.run(signal)
              if (prefetched) print({ oldestUnreadPrefetch: prefetched })
            },
            // 预取有自己的90秒/5分钟请求预算和三波库存上限。模型校准不能拖延下一次发现。
            async function tagEntries(signal) {
              if (!ruleSourcesReady || ruleSourceRefreshRunning || !modelBackoff.canStart()) return
              contentTagWaveRunning = true
              try {
                const result = await runContentTagWorker({
                  tags: store.contentTags,
                  aiConfig,
                  runtimeDir: join(dataDir, "runtime"),
                  signal,
                  execute: modelBackoff.execute,
                  waitForWrite: (write) => store.waitForWrite(write),
                  reportTiming: (timing) => print({ contentTagTiming: timing }),
                })
                if (result) print({ contentTags: result })
              } finally {
                contentTagWaveRunning = false
              }
            },
            async function dedupeEntries(signal) {
              if (!ruleSourcesReady) return
              contentDedupeBatchRunning = true
              try {
                const result = await runContentDedupeWorker({
                  store,
                  aiConfig,
                  reader,
                  runtimeDir: join(dataDir, "runtime"),
                  signal,
                  canStart: () => modelBackoff.canStart(),
                  execute: modelBackoff.execute,
                })
                if (result) print({ contentDedupe: result })
              } finally {
                contentDedupeBatchRunning = false
              }
            },
            async function planStories(signal) {
              const now = Date.now()
              if (
                signal.aborted ||
                !ruleSourcesReady ||
                now < nextContentStoryPlan ||
                !store.schedule.snapshot().config?.enabled
              )
                return
              // 只筛选入库候选，不调用模型；写作通道繁忙时也继续清理没有互补材料的主题。
              nextContentStoryPlan = now + 5_000
              const versions: Array<{ id: string; signature: string }> = []
              const queued = await store.waitForWrite(() =>
                store.contentStories.plan(store.contentDedupe, now, 32, (id, signature) =>
                  versions.push({ id, signature }),
                ),
              )
              // 独立记录真实进入待写的数量，便于区分库存和每小时新增。
              if (queued)
                print({ contentStoryPlan: { at: new Date(now).toISOString(), queued, versions } })
            },
            ...Array.from(
              { length: roles.once ? 1 : CONTENT_STORY_CONCURRENCY },
              () =>
                async function writeStory(signal: AbortSignal) {
                  if (!ruleSourcesReady || !modelBackoff.canStart()) return
                  // 标签和去重有批次时各预留一格，空闲时由不同主题的综述填满。
                  // 同一主题仍须等待自己的标签与去重落定，发布时重新核对材料。
                  const maxConcurrent =
                    CONTENT_STORY_CONCURRENCY -
                    Number(contentTagWaveRunning) -
                    Number(contentDedupeBatchRunning)
                  const result = await runContentStoryWorker({
                    store,
                    aiConfig,
                    reader,
                    runtimeDir: join(dataDir, "runtime"),
                    signal,
                    canStart: () => modelBackoff.canStart(),
                    execute: modelBackoff.execute,
                    plan: false,
                    maxConcurrent,
                    reportTiming: (timing) => print({ contentStoryTiming: timing }),
                  })
                  if (result) print({ contentStories: result })
                },
            ),
            async function scanHiddenReads(signal) {
              // 查找新隐藏原文与发送读态分开，官方扫描慢时既有队列仍能同步。
              const now = Date.now()
              if (!ruleSourcesReady || now < nextRecentHiddenScan) return
              nextRecentHiddenScan = now + 5 * 60_000
              const scanned = await scanRecentHiddenReads({ store, reader, signal, now })
              if (scanned) print({ hiddenReadScan: scanned })
            },
            async function syncHiddenReadQueue(signal) {
              // 独立低频检查增量队列，空闲时不查询角色投影或官方接口。
              const now = Date.now()
              if (!ruleSourcesReady || now < nextHiddenReadCheck) return
              nextHiddenReadCheck = now + 5_000
              // 另一进程在初始化期间改库时会推迟激活，等下轮再确认，避免在队列就绪前吞掉回执。
              try {
                if (!(await store.waitForWrite(activateHiddenReads))) return
                // 确认事件卡成员并同步新入组原文的已读状态，卡片由阅读操作单独标读。
                await store.waitForWrite(() => store.contentRoundups.confirmMembers())
              } catch (error) {
                if (reportDbDeferral("confirmRoundupMembers", error)) return
                throw error
              }
              const result = await syncNewHiddenReads({
                ownerId: () => store.ownerId,
                outbox: store.hiddenRead,
                allowed: () => store.schedule.activation().enabled,
                hidden: (items) => hiddenReadEligibility(store, items),
                reader,
                signal,
              })
              if (result) print({ hiddenRead: result })
            },
          ],
          shouldReload: () =>
            workerReleaseChanged(
              process.env.FOLO_INFORMATION_RUNTIME_POINTER,
              process.env.FOLO_INFORMATION_WORKER_RUNTIME,
            ),
        })
      } else {
        // 独立网页只等待关闭信号，所有后台规则始终由持锁的执行器处理。
        await new Promise<void>((resolveStop) => {
          if (controller.signal.aborted) resolveStop()
          else controller.signal.addEventListener("abort", () => resolveStop(), { once: true })
        })
      }
    } finally {
      try {
        await legacy?.close()
        if (server?.listening)
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      } finally {
        unlock()
        process.removeListener("SIGTERM", stop)
        process.removeListener("SIGINT", stop)
      }
    }
  } else throw new Error("unknown_command")
}

try {
  await main()
} catch (error) {
  // 不打印原始异常对象，避免上游响应或子进程内容泄漏。
  const commandErrors = new Set([
    "invalid_worker_lock",
    "worker_already_running",
    "source_required",
    "entry_required",
    "invalid_budget",
    "scan_not_resumable",
    "list_source_required",
    "unknown_command",
    "production_web_build_required",
  ])
  // 只记录 SQLite 的数字错误码和执行线程，不输出查询、文章或模型返回。
  const sqliteErrcode =
    error instanceof Error &&
    "code" in error &&
    error.code === "ERR_SQLITE_ERROR" &&
    "errcode" in error &&
    typeof error.errcode === "number"
      ? error.errcode
      : undefined
  print({
    error:
      error instanceof Error && commandErrors.has(error.message) ? error.message : errorCode(error),
    sqliteErrcode,
    sql: sqliteFailure(error),
    ...(isLegacyWorker()
      ? { workerLane: "legacy", at: new Date().toISOString() }
      : command === "worker"
        ? { workerLane: "main", at: new Date().toISOString() }
        : {}),
  })
  process.exitCode = 1
} finally {
  try {
    await store.close()
  } finally {
    releaseProjectionLock?.()
  }
}

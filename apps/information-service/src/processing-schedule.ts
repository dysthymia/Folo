import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { ScheduleScope } from "@follow/information-core"
import { scheduleScopeSchema } from "@follow/information-core"

export const defaultScheduleTimes = ["08:00", "12:00", "15:00", "20:00", "23:00"] as const

export type ProcessingScheduleInput = {
  /** 运行范围描述符（§2 D4）。旧调用方只传 sourceKeys 时退化为 fixed。 */
  scope?: ScheduleScope
  sourceKeys: readonly string[]
  historySince: string
  timeZone: string
  enabled: boolean
  /** 列表加载也可唤醒后台；enabled 仍是总暂停开关。 */
  runOnListLoad?: boolean
  /** 新内容模式以首次入库时间建立启用水位；旧计划缺失时仍按列表加载运行。 */
  classification?: { mode: "new_content" | "list_loaded"; enabledAt: string }
  times?: readonly string[]
  pollIntervalMinutes?: number | null
  readyBy?: { leadMinutes: number } | null
}

export type ProcessingScheduleConfig = {
  /** 运行范围描述符（§2 D4）。旧记录读为 fixed。 */
  scope: ScheduleScope
  /** 已解析的实际范围名单；fixed 与描述符一致，all/category 在后台按订阅快照解析。 */
  sourceKeys: string[]
  historySince: string
  timeZone: string
  enabled: boolean
  runOnListLoad: boolean
  classification?: { mode: "new_content" | "list_loaded"; enabledAt: string }
  times: string[]
  pollIntervalMinutes: number | null
  readyBy: { leadMinutes: number } | null
}

export type ProcessingScheduleSnapshot = {
  revision: number
  config: ProcessingScheduleConfig | null
}

export type ProcessingScheduleReadingStatus = {
  revision: number
  enabled: boolean
  timeZone: string | null
  nextScheduledStartLocal: string | null
  nextScheduledReadyLocal: string | null
  readyByLeadMinutes: number | null
  pollIntervalMinutes: number | null
  nextPollAt: string | null
}

export type ProcessingTriggerKind = "scheduled" | "catchup" | "poll" | "manual" | "list_loaded"
export type ProcessingTriggerStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "retry_wait"
  | "needs_context"
  | "deferred_budget"
  | "failed"
  | "cancelled"

export type ProcessingTarget = { sourceKey: string; itemId: string }

export type ProcessingTrigger = {
  /** 身份跨正文水合换代保持稳定，不能只存旧 input seq。 */
  targets?: ProcessingTarget[]
  id: string
  kind: ProcessingTriggerKind
  dedupeKey: string
  configRevision: number
  sourceKeys: string[]
  historySince: string
  timeZone: string
  scheduledFor: string | null
  cutoffAt: string
  status: ProcessingTriggerStatus
  leaseToken: string | null
  leaseUntil: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

export class ProcessingScheduleError extends Error {
  constructor(
    public readonly code:
      | "owner_required"
      | "owner_mismatch"
      | "revision_conflict"
      | "invalid_schedule"
      | "invalid_time"
      | "invalid_timezone"
      | "invalid_source_keys"
      | "invalid_dedupe_key",
  ) {
    super(code)
    this.name = "ProcessingScheduleError"
  }
}

type LocalTime = { date: string; minute: number }
type TriggerDraft = Omit<
  ProcessingTrigger,
  "id" | "status" | "leaseToken" | "leaseUntil" | "startedAt" | "finishedAt" | "error"
>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function parseIso(value: unknown, code: "invalid_schedule" | "invalid_time"): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new ProcessingScheduleError(code)
  return new Date(value).toISOString()
}

function parseTime(value: unknown): { value: string; minute: number } {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value))
    throw new ProcessingScheduleError("invalid_schedule")
  const hour = Number(value.slice(0, 2))
  const minute = Number(value.slice(3, 5))
  return { value, minute: hour * 60 + minute }
}

function sourceKeys(value: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.some((key) => typeof key !== "string"))
    throw new ProcessingScheduleError("invalid_source_keys")
  const keys = unique(value)
  if (
    (!allowEmpty && !keys.length) ||
    keys.some(
      (key) =>
        !/^(?:(?:feed|list|inbox)\/[^/\s]+|x\/search\/[^/\s]+)$/u.test(key) || key.length > 300,
    )
  )
    throw new ProcessingScheduleError("invalid_source_keys")
  return keys.sort()
}

function timeZone(value: unknown): string {
  if (typeof value !== "string" || !value) throw new ProcessingScheduleError("invalid_timezone")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format()
    return value
  } catch {
    throw new ProcessingScheduleError("invalid_timezone")
  }
}

function normalizeConfig(input: unknown): ProcessingScheduleConfig {
  if (!isRecord(input) || typeof input.enabled !== "boolean")
    throw new ProcessingScheduleError("invalid_schedule")
  if (input.runOnListLoad !== undefined && typeof input.runOnListLoad !== "boolean")
    throw new ProcessingScheduleError("invalid_schedule")
  const timesValue = input.times === undefined ? defaultScheduleTimes : input.times
  if (!Array.isArray(timesValue)) throw new ProcessingScheduleError("invalid_schedule")
  const times = unique(timesValue.map((value) => parseTime(value).value)).sort()
  if (!times.length || times.length > 10) throw new ProcessingScheduleError("invalid_schedule")
  const readyBy =
    input.readyBy === undefined || input.readyBy === null
      ? null
      : isRecord(input.readyBy) &&
          typeof input.readyBy.leadMinutes === "number" &&
          Number.isInteger(input.readyBy.leadMinutes) &&
          input.readyBy.leadMinutes > 0 &&
          input.readyBy.leadMinutes <= 720
        ? { leadMinutes: input.readyBy.leadMinutes }
        : (() => {
            throw new ProcessingScheduleError("invalid_schedule")
          })()
  // 首版将 ready_by 限制在同一当地日期，避免跨日启动被误写成前一天的计划时点。
  if (readyBy && readyBy.leadMinutes > Math.min(...times.map((value) => parseTime(value).minute)))
    throw new ProcessingScheduleError("invalid_schedule")
  const pollIntervalMinutes =
    input.pollIntervalMinutes === undefined || input.pollIntervalMinutes === null
      ? null
      : typeof input.pollIntervalMinutes === "number" &&
          Number.isInteger(input.pollIntervalMinutes) &&
          input.pollIntervalMinutes >= 5 &&
          input.pollIntervalMinutes <= 24 * 60
        ? input.pollIntervalMinutes
        : (() => {
            throw new ProcessingScheduleError("invalid_schedule")
          })()
  // 运行范围三态（§2 D4）：新格式显式带 mode 描述符；旧记录只有扁平 sourceKeys，等价 fixed。
  const parsedScope = isRecord(input.scope) ? scheduleScopeSchema.safeParse(input.scope) : null
  if (input.scope !== undefined && !parsedScope?.success)
    throw new ProcessingScheduleError("invalid_schedule")
  let scope: ScheduleScope
  let resolvedKeys: string[]
  if (parsedScope?.success) {
    scope = parsedScope.data
    if (scope.mode === "fixed") {
      resolvedKeys = sourceKeys(scope.sourceKeys)
      // 描述符是 fixed 的权威名单：顶层扁平字段与它不一致时以描述符为准，避免两份名单漂移。
      scope = { mode: "fixed", sourceKeys: resolvedKeys }
    } else {
      // 动态范围允许当前为空，保存时的旧名单只用于兼容，后台 snapshot 会重新解析。
      resolvedKeys = sourceKeys(input.sourceKeys, true)
    }
  } else if (Array.isArray(input.sourceKeys)) {
    resolvedKeys = sourceKeys(input.sourceKeys)
    scope = { mode: "fixed", sourceKeys: resolvedKeys }
  } else {
    throw new ProcessingScheduleError("invalid_schedule")
  }
  return {
    scope,
    sourceKeys: resolvedKeys,
    historySince: parseIso(input.historySince, "invalid_schedule"),
    timeZone: timeZone(input.timeZone),
    enabled: input.enabled,
    runOnListLoad: input.runOnListLoad !== false,
    ...(input.classification === undefined
      ? {}
      : {
          classification: (() => {
            if (
              !isRecord(input.classification) ||
              !["new_content", "list_loaded"].includes(String(input.classification.mode))
            )
              throw new ProcessingScheduleError("invalid_schedule")
            return {
              mode: input.classification.mode as "new_content" | "list_loaded",
              enabledAt: parseIso(input.classification.enabledAt, "invalid_schedule"),
            }
          })(),
        }),
    times,
    pollIntervalMinutes,
    readyBy,
  }
}

function instant(value: Date | string): string {
  return value instanceof Date
    ? parseIso(value.toISOString(), "invalid_time")
    : parseIso(value, "invalid_time")
}

function localTime(iso: string, zone: string): LocalTime {
  const fields = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    fields.find((field) => field.type === type)!.value
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    minute: Number(part("hour")) * 60 + Number(part("minute")),
  }
}

function dayDifference(from: string, to: string): number {
  const atMidnight = (date: string) => Date.parse(`${date}T00:00:00.000Z`)
  return Math.round((atMidnight(to) - atMidnight(from)) / 86_400_000)
}

function slotId(date: string, time: string): string {
  return `${date}T${time}`
}

function addLocalDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function localMinute(date: string, minute: number): string {
  const hour = String(Math.floor(minute / 60)).padStart(2, "0")
  const minutePart = String(minute % 60).padStart(2, "0")
  return `${date}T${hour}:${minutePart}`
}

// 计划时点按本地钟表比较：春季跳过的时刻会在下一次 tick 触发，秋季重复时刻共用同一个 slot ID。
function dueSlots(
  previous: string | null,
  now: string,
  config: ProcessingScheduleConfig,
): { slots: string[]; catchup: boolean } {
  const current = localTime(now, config.timeZone)
  const lead = config.readyBy?.leadMinutes ?? 0
  const scheduled = config.times.map((time) => ({
    time,
    triggerMinute: parseTime(time).minute - lead,
  }))
  const matching = (date: string, lowerExclusive: number, upperInclusive: number) =>
    scheduled
      .filter(
        ({ triggerMinute }) => triggerMinute > lowerExclusive && triggerMinute <= upperInclusive,
      )
      .map(({ time }) => slotId(date, time))
  if (!previous) {
    const slots = matching(current.date, -1, current.minute)
    return { slots, catchup: slots.length > 1 }
  }
  const prior = localTime(previous, config.timeZone)
  const days = dayDifference(prior.date, current.date)
  if (days < 0 || (days === 0 && current.minute < prior.minute)) {
    // 秋季回拨后仅观察当前钟表窗口；已创建的同日 slot 会由唯一键防止第二次运行。
    const slots = matching(current.date, -1, current.minute)
    return { slots, catchup: false }
  }
  if (days === 0) {
    const slots = matching(current.date, prior.minute, current.minute)
    return { slots, catchup: slots.length > 1 }
  }
  const first = matching(prior.date, prior.minute, 24 * 60)
  const last = matching(current.date, -1, current.minute)
  // 跨多日必然至少错过一个完整计划日，因此仍只提交一个合并追赶任务。
  return { slots: [...first, ...last], catchup: days > 1 || first.length + last.length > 1 }
}

// 独立调度基础层只保存任务意图、租约和范围快照；实际读取与模型执行由上层 worker 接入。
export class ProcessingScheduleStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly owner: () => string | null,
    private readonly resolveRuleSources?: (scope: ScheduleScope) => string[],
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS processing_schedule (
        id INTEGER PRIMARY KEY CHECK(id=1), owner_id TEXT NOT NULL, revision INTEGER NOT NULL,
        body TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_schedule_state (
        id INTEGER PRIMARY KEY CHECK(id=1), last_tick_at TEXT, last_poll_at TEXT
      );
      CREATE TABLE IF NOT EXISTS processing_schedule_triggers (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
        kind TEXT NOT NULL, config_revision INTEGER NOT NULL, source_keys TEXT NOT NULL,
        history_since TEXT NOT NULL, time_zone TEXT NOT NULL, scheduled_for TEXT,
        cutoff_at TEXT NOT NULL, status TEXT NOT NULL, lease_token TEXT, lease_until TEXT,
        created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, error TEXT,
        UNIQUE(owner_id, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS processing_schedule_trigger_claim
        ON processing_schedule_triggers(owner_id, status, lease_until, created_at);
      CREATE TABLE IF NOT EXISTS processing_list_load_signatures (
        owner_id TEXT NOT NULL, target_key TEXT NOT NULL, config_revision INTEGER NOT NULL,
        signature TEXT NOT NULL, trigger_id TEXT NOT NULL,
        PRIMARY KEY(owner_id,target_key,config_revision)
      );
      INSERT OR IGNORE INTO processing_schedule_state VALUES(1, NULL, NULL);
    `)
    this.migrateTargets()
  }

  // 旧库原位补列；明确列名插入兼容新旧表，已有批次保持原范围。
  private migrateTargets() {
    const columns = this.db.prepare("PRAGMA table_info(processing_schedule_triggers)").all()
    if (!columns.some((column) => column.name === "targets"))
      this.db.exec("ALTER TABLE processing_schedule_triggers ADD COLUMN targets TEXT")
  }

  private transaction<T>(operation: () => T): T {
    // 可嵌入 Store 的外层事务，确保水位推进和触发记录不会半提交。
    this.db.exec("SAVEPOINT processing_schedule_write")
    try {
      const value = operation()
      this.db.exec("RELEASE processing_schedule_write")
      return value
    } catch (error) {
      this.db.exec("ROLLBACK TO processing_schedule_write; RELEASE processing_schedule_write")
      throw error
    }
  }

  private ownerId(): string {
    const ownerId = this.owner()
    if (!ownerId) throw new ProcessingScheduleError("owner_required")
    return ownerId
  }

  // 授权和空闲轮询只需总开关与版本，不展开动态计划的订阅清单。
  activation() {
    const row = this.db
      .prepare(
        "SELECT revision,json_extract(body,'$.enabled') AS enabled FROM processing_schedule WHERE id=1 AND owner_id=?",
      )
      .get(this.owner())
    return { revision: Number(row?.revision ?? 0), enabled: row?.enabled === 1 }
  }

  // 总暂停也撤销旧自动队列，不能让历史任务绕过暂停；保留记录与所有处理材料。
  cancelPausedAutomatic(): { id: string; status: "cancelled" } | null {
    const config = this.activation()
    if (!config.revision || config.enabled) return null
    const queued = this.db
      .prepare(
        "SELECT id FROM processing_schedule_triggers WHERE owner_id=? AND kind<>'manual' AND status IN ('pending','running') ORDER BY created_at,id LIMIT 1",
      )
      .get(this.ownerId())
    if (!queued) return null
    this.db
      .prepare(
        "UPDATE processing_schedule_triggers SET status='cancelled',lease_token=NULL,lease_until=NULL,finished_at=?,error='schedule_paused' WHERE owner_id=? AND kind<>'manual' AND status IN ('pending','running')",
      )
      .run(new Date().toISOString(), this.ownerId())
    return { id: String(queued.id), status: "cancelled" }
  }

  // 暂停自动规则后不做订阅发现或解析规则；只有新的显式手动批次可以唤醒执行器。
  canRun(): boolean {
    const config = this.activation()
    if (!config.revision) return false
    return (
      Boolean(config.enabled) ||
      Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM processing_schedule_triggers WHERE owner_id=? AND kind='manual' AND status IN ('pending','running') LIMIT 1",
          )
          .get(this.ownerId()),
      )
    )
  }

  snapshot({ resolveSources = true } = {}): ProcessingScheduleSnapshot {
    const ownerId = this.ownerId()
    const row = this.db
      .prepare("SELECT owner_id,revision,body FROM processing_schedule WHERE id=1")
      .get()
    if (!row) return { revision: 0, config: null }
    if (String(row.owner_id) !== ownerId) throw new ProcessingScheduleError("owner_mismatch")
    const config = normalizeConfig(JSON.parse(String(row.body)))
    // 每次读取按当前规则与订阅解析，让后来新增的匹配来源自动进入下一轮。
    if (resolveSources && config.scope.mode !== "fixed" && this.resolveRuleSources)
      config.sourceKeys = this.resolveRuleSources(config.scope)
    return { revision: Number(row.revision), config }
  }

  readingStatus(now: Date | string = new Date()): ProcessingScheduleReadingStatus {
    const snapshot = this.snapshot()
    const config = snapshot.config
    if (!config)
      return {
        revision: snapshot.revision,
        enabled: false,
        timeZone: null,
        nextScheduledStartLocal: null,
        nextScheduledReadyLocal: null,
        readyByLeadMinutes: null,
        pollIntervalMinutes: null,
        nextPollAt: null,
      }
    const at = instant(now)
    const current = localTime(at, config.timeZone)
    const lead = config.readyBy?.leadMinutes ?? 0
    const scheduled = config.times.map((time) => ({
      readyMinute: parseTime(time).minute,
      startMinute: parseTime(time).minute - lead,
    }))
    const nextToday = scheduled.find(({ startMinute }) => startMinute > current.minute)
    const next = nextToday ?? scheduled[0]!
    const nextDate = nextToday ? current.date : addLocalDays(current.date, 1)
    const state = this.db
      .prepare("SELECT last_poll_at FROM processing_schedule_state WHERE id=1")
      .get()
    const lastPollAt = state?.last_poll_at == null ? null : String(state.last_poll_at)
    const nextPollAt =
      config.enabled && config.pollIntervalMinutes !== null
        ? lastPollAt
          ? new Date(
              Math.max(
                Date.parse(at),
                Date.parse(lastPollAt) + config.pollIntervalMinutes * 60_000,
              ),
            ).toISOString()
          : at
        : null
    return {
      revision: snapshot.revision,
      enabled: config.enabled,
      timeZone: config.timeZone,
      // 固定计划展示 ready_by 后的真实启动钟点，同时保留目标就绪钟点供界面解释。
      nextScheduledStartLocal: config.enabled ? localMinute(nextDate, next.startMinute) : null,
      nextScheduledReadyLocal: config.enabled ? localMinute(nextDate, next.readyMinute) : null,
      readyByLeadMinutes: config.readyBy?.leadMinutes ?? null,
      pollIntervalMinutes: config.pollIntervalMinutes,
      nextPollAt,
    }
  }

  save(input: ProcessingScheduleInput, expectedRevision: number): ProcessingScheduleSnapshot {
    const config = normalizeConfig(input)
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
      throw new ProcessingScheduleError("revision_conflict")
    return this.transaction(() => {
      const ownerId = this.ownerId()
      const previous = this.snapshot()
      if (previous.revision !== expectedRevision)
        throw new ProcessingScheduleError("revision_conflict")
      // 首次保存新功能建立当前水位；普通计划编辑保留原水位，避免重新回跑历史。
      config.classification ??= previous.config?.classification ?? {
        mode: "new_content",
        enabledAt: new Date().toISOString(),
      }
      const revision = previous.revision + 1
      this.db
        .prepare("INSERT OR REPLACE INTO processing_schedule VALUES(1,?,?,?,?)")
        .run(ownerId, revision, JSON.stringify(config), new Date().toISOString())
      // 计划改动后重新观察当前本地日，只建立一个合并追赶而不按旧时点重复排队。
      this.db
        .prepare(
          "UPDATE processing_schedule_state SET last_tick_at=NULL,last_poll_at=NULL WHERE id=1",
        )
        .run()
      return { revision, config }
    })
  }

  tick(now: Date | string): ProcessingTrigger[] {
    const cutoffAt = instant(now)
    return this.transaction(() => {
      const snapshot = this.snapshot()
      if (!snapshot.config?.enabled || !snapshot.config.sourceKeys.length) return []
      const config = snapshot.config
      const state = this.db
        .prepare("SELECT last_tick_at,last_poll_at FROM processing_schedule_state WHERE id=1")
        .get()!
      const due = dueSlots(
        state.last_tick_at === null ? null : String(state.last_tick_at),
        cutoffAt,
        config,
      )
      const created: ProcessingTrigger[] = []
      if (due.slots.length) {
        const kind: ProcessingTriggerKind = due.catchup ? "catchup" : "scheduled"
        const scheduledFor = due.catchup ? null : due.slots[0]!
        const key = due.catchup
          ? `catchup:${snapshot.revision}:${due.slots[0]}:${due.slots.at(-1)}`
          : `scheduled:${snapshot.revision}:${scheduledFor}`
        const trigger = this.createTrigger({
          kind,
          dedupeKey: key,
          configRevision: snapshot.revision,
          sourceKeys: config.sourceKeys,
          historySince: config.historySince,
          timeZone: config.timeZone,
          scheduledFor,
          cutoffAt,
          createdAt: cutoffAt,
        })
        if (trigger.created) created.push(trigger.trigger)
      }
      const lastPollAt = state.last_poll_at === null ? null : String(state.last_poll_at)
      const pollDue =
        config.pollIntervalMinutes !== null &&
        (!lastPollAt ||
          Date.parse(cutoffAt) - Date.parse(lastPollAt) >= config.pollIntervalMinutes * 60_000)
      // 固定计划优先，同一次 tick 不另开轮询任务，避免重复扫描同一窗口。
      if (pollDue && due.slots.length === 0) {
        const local = localTime(cutoffAt, config.timeZone)
        const bucket = Math.floor(Date.parse(cutoffAt) / (config.pollIntervalMinutes! * 60_000))
        const trigger = this.createTrigger({
          kind: "poll",
          dedupeKey: `poll:${snapshot.revision}:${bucket}`,
          configRevision: snapshot.revision,
          sourceKeys: config.sourceKeys,
          historySince: config.historySince,
          timeZone: config.timeZone,
          scheduledFor: `${local.date}T${String(Math.floor(local.minute / 60)).padStart(2, "0")}:${String(local.minute % 60).padStart(2, "0")}`,
          cutoffAt,
          createdAt: cutoffAt,
        })
        if (trigger.created) created.push(trigger.trigger)
      }
      this.db
        .prepare("UPDATE processing_schedule_state SET last_tick_at=?,last_poll_at=? WHERE id=1")
        .run(cutoffAt, pollDue ? cutoffAt : lastPollAt)
      return created
    })
  }

  manual(dedupeKey: string, now: Date | string): ProcessingTrigger {
    if (!dedupeKey.trim() || dedupeKey.length > 300)
      throw new ProcessingScheduleError("invalid_dedupe_key")
    const cutoffAt = instant(now)
    return this.transaction(() => {
      const snapshot = this.snapshot()
      if (!snapshot.config || !snapshot.config.sourceKeys.length)
        throw new ProcessingScheduleError("invalid_schedule")
      return this.createTrigger({
        kind: "manual",
        dedupeKey,
        configRevision: snapshot.revision,
        sourceKeys: snapshot.config.sourceKeys,
        historySince: snapshot.config.historySince,
        timeZone: snapshot.config.timeZone,
        scheduledFor: null,
        cutoffAt,
        createdAt: cutoffAt,
      }).trigger
    })
  }

  // 一个执行片段最多处理有限小批，剩余目标独立排队，网页更新与新列表不再等待整库清空。
  continueProcessing(trigger: ProcessingTrigger, targets: ProcessingTarget[], now: Date | string) {
    const snapshot = this.snapshot()
    if (
      !targets.length ||
      !snapshot.config ||
      snapshot.revision !== trigger.configRevision ||
      (!snapshot.config.enabled && trigger.kind !== "manual")
    )
      return null
    const at = instant(now)
    return this.createTrigger({
      kind: trigger.kind === "manual" || trigger.kind === "list_loaded" ? trigger.kind : "catchup",
      dedupeKey: `work:${trigger.id}`,
      configRevision: trigger.configRevision,
      sourceKeys: [...new Set(targets.map((target) => target.sourceKey))],
      targets,
      historySince: trigger.historySince,
      timeZone: trigger.timeZone,
      scheduledFor: null,
      cutoffAt: trigger.cutoffAt,
      createdAt: at,
    }).trigger
  }

  // 采集也分片交还租约；续采保留原范围与截止时间，不重启头部或重复领取已完成模型。
  continueSources(trigger: ProcessingTrigger, keys: string[], now: Date | string) {
    const current = this.snapshot()
    if (
      !keys.length ||
      !current.config ||
      current.revision !== trigger.configRevision ||
      (!current.config.enabled && trigger.kind !== "manual")
    )
      return null
    return this.createTrigger({
      kind: trigger.kind,
      dedupeKey: `${trigger.dedupeKey.startsWith("history:") ? "history" : "scan"}:${trigger.id}`,
      configRevision: trigger.configRevision,
      sourceKeys: keys,
      historySince: trigger.historySince,
      timeZone: trigger.timeZone,
      scheduledFor: null,
      cutoffAt: trigger.cutoffAt,
      createdAt: instant(now),
    }).trigger
  }

  // 历史补齐和每日迟到内容复核按单来源排队；日常增量与显式列表始终优先。
  reconcileHistory(sourceKeys: string[], now: Date | string) {
    const snapshot = this.snapshot()
    if (!snapshot.config?.enabled) return []
    const at = instant(now)
    return sourceKeys.map(
      (sourceKey) =>
        this.createTrigger({
          kind: "catchup",
          dedupeKey: `history:${snapshot.revision}:${at.slice(0, 10)}:${createHash("sha256").update(sourceKey).digest("hex").slice(0, 20)}`,
          configRevision: snapshot.revision,
          sourceKeys: [sourceKey],
          historySince: snapshot.config!.historySince,
          timeZone: snapshot.config!.timeZone,
          scheduledFor: null,
          cutoffAt: at,
          createdAt: at,
        }).trigger,
    )
  }

  listLoaded(
    targets: readonly ProcessingTarget[],
    now: Date | string,
    signatures?: ReadonlyMap<string, string>,
    allowedSourceKeys?: ReadonlySet<string>,
  ): ProcessingTrigger | null {
    const cutoffAt = instant(now)
    return this.transaction(() => {
      const snapshot = this.snapshot()
      const config = snapshot.config
      if (!config?.enabled || !config.runOnListLoad || !targets.length) return null
      const identity = (target: ProcessingTarget) =>
        JSON.stringify([target.sourceKey, target.itemId])
      const uniqueTargets = [
        ...new Map(targets.map((target) => [identity(target), target])).values(),
        // 列表入口可提供当前已授权的分类来源；定时计划的来源集合不随之扩张。
      ].filter((target) => (allowedSourceKeys ?? new Set(config.sourceKeys)).has(target.sourceKey))
      const active = this.db
        .prepare(
          "SELECT * FROM processing_schedule_triggers WHERE owner_id=? AND config_revision=? AND (status IN ('pending','running') OR finished_at>?) ORDER BY created_at,id",
        )
        .all(
          this.ownerId(),
          snapshot.revision,
          new Date(Date.parse(cutoffAt) - 60_000).toISOString(),
        )
        .map((row) => this.triggerFromRow(row))
      // 已运行的列表批次保持冻结；短冷却阻止同一次列表重取反复启动后处理。
      const covered = new Set(
        active.flatMap((trigger) => {
          if (
            trigger.kind !== "list_loaded" ||
            !(
              trigger.status === "running" ||
              (trigger.finishedAt && Date.parse(cutoffAt) - Date.parse(trigger.finishedAt) < 60_000)
            )
          )
            return []
          return (trigger.targets ?? [])
            .filter((target) => {
              if (!signatures) return true
              const key = identity(target)
              const previous = this.db
                .prepare(
                  "SELECT signature,trigger_id FROM processing_list_load_signatures WHERE owner_id=? AND target_key=? AND config_revision=?",
                )
                .get(this.ownerId(), key, snapshot.revision)
              // 相同身份正文或规则变化必须另排下一批，不能被正在执行的旧目标吞掉。
              return (
                previous?.trigger_id === trigger.id && previous.signature === signatures.get(key)
              )
            })
            .map(identity)
        }),
      )
      const remember = (trigger: ProcessingTrigger, accepted: readonly ProcessingTarget[]) => {
        if (signatures)
          for (const target of accepted) {
            const key = identity(target)
            this.db
              .prepare("INSERT OR REPLACE INTO processing_list_load_signatures VALUES(?,?,?,?,?)")
              .run(this.ownerId(), key, snapshot.revision, signatures.get(key) ?? "", trigger.id)
          }
        return trigger
      }
      const fresh = uniqueTargets.filter((target) => !covered.has(identity(target)))
      if (!fresh.length) return null
      const pending = active.find(
        (trigger) => trigger.status === "pending" && trigger.kind === "list_loaded",
      )
      if (pending) {
        const merged = [
          ...new Map(
            [...(pending.targets ?? []), ...fresh].map((target) => [identity(target), target]),
          ).values(),
        ]
        this.db
          .prepare(
            "UPDATE processing_schedule_triggers SET targets=?,source_keys=?,cutoff_at=? WHERE id=? AND status='pending'",
          )
          .run(
            JSON.stringify(merged),
            JSON.stringify(unique(merged.map((target) => target.sourceKey))),
            cutoffAt,
            pending.id,
          )
        return remember(
          this.triggerFromRow(
            this.db
              .prepare("SELECT * FROM processing_schedule_triggers WHERE id=?")
              .get(pending.id)!,
          ),
          fresh,
        )
      }
      const created = this.createTrigger({
        kind: "list_loaded",
        dedupeKey: `list_loaded:${snapshot.revision}:${randomUUID()}`,
        configRevision: snapshot.revision,
        sourceKeys: unique(fresh.map((target) => target.sourceKey)),
        targets: fresh,
        historySince: config.historySince,
        timeZone: config.timeZone,
        scheduledFor: null,
        cutoffAt,
        createdAt: cutoffAt,
      }).trigger
      return remember(created, fresh)
    })
  }

  refreshListSignatures(triggerId: string, signatures: ReadonlyMap<string, string>) {
    // 水合会换材料版本；完成后记住实际版本，且不能覆盖已另排下一批的新签名。
    for (const [key, signature] of signatures)
      this.db
        .prepare(
          "UPDATE processing_list_load_signatures SET signature=? WHERE owner_id=? AND target_key=? AND trigger_id=?",
        )
        .run(signature, this.ownerId(), key, triggerId)
  }

  recover(now: Date | string): number {
    const at = instant(now)
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE processing_schedule_triggers SET status='pending',lease_token=NULL,lease_until=NULL WHERE owner_id=? AND status='running' AND lease_until<=?",
        )
        .run(this.ownerId(), at)
      return Number(result.changes)
    })
  }

  claim(now: Date | string, leaseMs = 60_000): ProcessingTrigger | null {
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 30 * 60_000)
      throw new ProcessingScheduleError("invalid_time")
    const at = instant(now)
    return this.transaction(() => {
      this.recover(at)
      const ownerId = this.ownerId()
      const row = this.db
        .prepare(
          "SELECT * FROM processing_schedule_triggers WHERE owner_id=? AND status='pending' ORDER BY CASE WHEN dedupe_key LIKE 'history:%' THEN 2 WHEN dedupe_key LIKE 'work:%' OR dedupe_key LIKE 'scan:%' THEN 1 ELSE 0 END,created_at,id LIMIT 1",
        )
        .get(ownerId)
      if (!row) return null
      const id = String(row.id)
      const current = this.snapshot()
      // 手动排队先保存意图，首次领取才用 worker 已刷新的清单冻结；租约恢复不扩大旧批次。
      const refreshScope =
        !String(row.dedupe_key).startsWith("history:") &&
        !String(row.dedupe_key).startsWith("work:") &&
        !String(row.dedupe_key).startsWith("scan:") &&
        row.kind !== "list_loaded" &&
        row.started_at === null &&
        current.revision === Number(row.config_revision) &&
        current.config?.scope.mode !== "fixed"
      const frozenKeys =
        refreshScope && current.config
          ? current.config.sourceKeys
          : sourceKeys(JSON.parse(String(row.source_keys)))
      if (!frozenKeys.length) return null
      const leaseToken = randomUUID()
      const leaseUntil = new Date(Date.parse(at) + leaseMs).toISOString()
      const result = this.db
        .prepare(
          "UPDATE processing_schedule_triggers SET status='running',lease_token=?,lease_until=?,started_at=?,source_keys=? WHERE id=? AND status='pending'",
        )
        .run(leaseToken, leaseUntil, at, JSON.stringify(frozenKeys), id)
      if (result.changes !== 1) return null
      return this.triggerFromRow(
        this.db.prepare("SELECT * FROM processing_schedule_triggers WHERE id=?").get(id)!,
      )
    })
  }

  finish(
    id: string,
    leaseToken: string,
    status: Exclude<ProcessingTriggerStatus, "pending" | "running">,
    now: Date | string,
    error: string | null = null,
  ): boolean {
    const at = instant(now)
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE processing_schedule_triggers SET status=?,lease_token=NULL,lease_until=NULL,finished_at=?,error=? WHERE id=? AND owner_id=? AND status='running' AND lease_token=?",
        )
        .run(status, at, error, id, this.ownerId(), leaseToken)
      return result.changes === 1
    })
  }

  hasPendingTrigger(): boolean {
    // 空闲轮询只查一行，避免每秒加载完整运行历史。
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM processing_schedule_triggers WHERE owner_id=? AND status='pending' LIMIT 1",
        )
        .get(this.ownerId()),
    )
  }

  pendingTriggers(): ProcessingTrigger[] {
    // 列表事件只检查活动队列，不随累计运行历史增长而加载全部记录。
    return this.db
      .prepare(
        "SELECT * FROM processing_schedule_triggers WHERE owner_id=? AND status='pending' ORDER BY created_at,id",
      )
      .all(this.ownerId())
      .map((row) => this.triggerFromRow(row))
  }

  triggers(): ProcessingTrigger[] {
    const ownerId = this.ownerId()
    return this.db
      .prepare("SELECT * FROM processing_schedule_triggers WHERE owner_id=? ORDER BY created_at,id")
      .all(ownerId)
      .map((row) => this.triggerFromRow(row))
  }

  // 调试轮询只读当前账号的队列计数和一轮记录，避免传输全部运行历史。
  debugRun() {
    const ownerId = this.ownerId()
    const counts = this.db
      .prepare(
        "SELECT SUM(status='pending') AS pending,SUM(status='running') AS running FROM processing_schedule_triggers WHERE owner_id=?",
      )
      .get(ownerId)!
    const row = this.db
      .prepare(
        `SELECT * FROM processing_schedule_triggers WHERE owner_id=?
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,created_at DESC,id DESC LIMIT 1`,
      )
      .get(ownerId)
    return {
      pending: Number(counts.pending ?? 0),
      running: Number(counts.running ?? 0),
      run: row ? this.triggerFromRow(row) : null,
    }
  }

  private createTrigger(draft: TriggerDraft): { trigger: ProcessingTrigger; created: boolean } {
    const ownerId = this.ownerId()
    const id = randomUUID()
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO processing_schedule_triggers (id,owner_id,dedupe_key,kind,config_revision,source_keys,history_since,time_zone,scheduled_for,cutoff_at,status,lease_token,lease_until,created_at,started_at,finished_at,error,targets) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        ownerId,
        draft.dedupeKey,
        draft.kind,
        draft.configRevision,
        JSON.stringify(draft.sourceKeys),
        draft.historySince,
        draft.timeZone,
        draft.scheduledFor,
        draft.cutoffAt,
        "pending",
        null,
        null,
        draft.createdAt,
        null,
        null,
        null,
        draft.targets ? JSON.stringify(draft.targets) : null,
      )
    const row = this.db
      .prepare("SELECT * FROM processing_schedule_triggers WHERE owner_id=? AND dedupe_key=?")
      .get(ownerId, draft.dedupeKey)!
    return { trigger: this.triggerFromRow(row), created: result.changes === 1 }
  }

  private triggerFromRow(row: Record<string, unknown>): ProcessingTrigger {
    return {
      ...(row.targets == null
        ? {}
        : { targets: JSON.parse(String(row.targets)) as ProcessingTarget[] }),
      id: String(row.id),
      kind: String(row.kind) as ProcessingTriggerKind,
      dedupeKey: String(row.dedupe_key),
      configRevision: Number(row.config_revision),
      sourceKeys: sourceKeys(JSON.parse(String(row.source_keys))),
      historySince: parseIso(row.history_since, "invalid_schedule"),
      timeZone: timeZone(row.time_zone),
      scheduledFor: row.scheduled_for === null ? null : String(row.scheduled_for),
      cutoffAt: parseIso(row.cutoff_at, "invalid_time"),
      status: String(row.status) as ProcessingTriggerStatus,
      leaseToken: row.lease_token === null ? null : String(row.lease_token),
      leaseUntil: row.lease_until === null ? null : String(row.lease_until),
      createdAt: parseIso(row.created_at, "invalid_time"),
      startedAt: row.started_at === null ? null : String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
      error: row.error === null ? null : String(row.error),
    }
  }
}

import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type {
  ArticleRecordEntry,
  ArticleRecordRef,
  ArticleRecordsJournal,
  ArticleRecordStage,
  ArticleRecordWrite,
} from "./article-records-journal"
import {
  articleRecordUrlKey,
  safeArticleRecordText,
  safeArticleRecordValue,
} from "./article-records-journal"
import type { ArchiveEntry, ArticleRecordLookup } from "./article-records-lookup"
import { ArticleArchiveLookup } from "./article-records-lookup"
import type { ContentDedupeStore } from "./content-dedupe"

type View = Pick<
  ArticleRecordWrite,
  | "status"
  | "execution"
  | "rule"
  | "version"
  | "model"
  | "batchId"
  | "callId"
  | "durationMs"
  | "inputSummary"
  | "rawResponse"
  | "parsed"
  | "action"
  | "reason"
  | "usage"
> & {
  recordId: string
  stage: ArticleRecordStage | "dedupe"
  timestamp: number | null
  origin: "recorded" | "historical"
  materialFingerprint?: string
  rawResponseState: ArticleRecordEntry["rawResponseState"]
}
const json = (value: unknown): unknown => {
  if (typeof value !== "string") return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}
const str = (v: unknown) => (typeof v === "string" && v.length ? v : undefined)
function stamp(v: unknown) {
  const n = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN
  return Number.isFinite(n) ? n : null
}
function text(v: unknown, max = 2048) {
  return typeof v === "string" ? safeArticleRecordText(v, max).text : undefined
}
function entryView(ref: ArticleRecordRef): ArchiveEntry | null {
  if (
    safeArticleRecordText(ref.sourceKey, 512).state !== "stored" ||
    safeArticleRecordText(ref.id, 512).state !== "stored"
  )
    return null
  return {
    id: ref.id,
    sourceKey: ref.sourceKey,
    url: articleRecordUrlKey(ref.url) ? (text(ref.url, 4096) ?? null) : null,
    title: text(ref.title, 2048) ?? null,
  }
}
function captured(row: ArticleRecordEntry): View {
  const {
    ref,
    recordId,
    recordedAt,
    startedAt,
    truncated: _truncated,
    redacted: _redacted,
    ...body
  } = row
  return {
    ...body,
    recordId: `call/${recordId}`,
    origin: "recorded",
    timestamp: startedAt ?? recordedAt,
    inputSummary: ref.inputSummary ?? body.inputSummary,
    materialFingerprint: ref.materialFingerprint ?? undefined,
    parsed:
      ref.parsed !== undefined && body.parsed !== undefined
        ? { item: ref.parsed, batch: body.parsed }
        : (ref.parsed ?? body.parsed),
    action: ref.action ?? body.action,
    reason: ref.reason ?? body.reason,
  }
}

export class ArticleRecords {
  private readonly archive: ArticleArchiveLookup
  constructor(
    private readonly db: DatabaseSync,
    path: string,
    private readonly journal: ArticleRecordsJournal,
    private readonly dedupe: ContentDedupeStore,
  ) {
    this.archive = new ArticleArchiveLookup(db, path)
  }

  async search(owner: string | null, query: ArticleRecordLookup) {
    const empty = {
      entries: [] as ArchiveEntry[],
      selected: null,
      records: [] as View[],
      journalUnavailable: false,
    }
    if (
      !owner ||
      (!query.id && !query.url) ||
      this.db.prepare("SELECT value FROM metadata WHERE key='owner'").get()?.value !== owner
    )
      return empty
    let journalUnavailable = false
    const [old, fresh] = await Promise.all([
      this.archive.find(owner, query),
      this.journal.find(owner, query).catch(() => {
        journalUnavailable = true
        return []
      }),
    ])
    const matches = new Map<string, ArchiveEntry>()
    for (const ref of [...old, ...fresh]) {
      const item = entryView(ref)
      if (!item) continue
      const key = JSON.stringify([item.sourceKey, item.id])
      if (!matches.has(key)) matches.set(key, item)
    }
    const entries = [...matches.values()]
      .sort((a, b) => a.id.localeCompare(b.id) || a.sourceKey.localeCompare(b.sourceKey))
      .slice(0, 100)
    // 一次按来源主键取可读订阅名；同名订阅、已取消订阅仍可凭 sourceKey 和 ID 区分。
    if (entries.length) {
      const titles = this.db
        .prepare(
          `SELECT key,json_extract(body,'$.title') AS title FROM sources
        WHERE key IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify([...new Set(entries.map((e) => e.sourceKey))]))
      const names = new Map(titles.map((row) => [row.key, text(row.title, 512)]))
      for (const entry of entries) entry.sourceTitle = names.get(entry.sourceKey)
    }
    if (entries.length !== 1) return { ...empty, entries, journalUnavailable }
    const selected = entries[0]!
    const records = this.historical(owner, selected)
    const calls = await this.journal.read(owner, selected.sourceKey, selected.id).catch(() => {
      journalUnavailable = true
      return []
    })
    records.push(...calls.map(captured))
    // 没有可验证时刻的历史快照放在最后，不能以文章发布时间充当处理时间。
    records.sort((a, b) => (b.timestamp ?? -1) - (a.timestamp ?? -1))
    return { entries, selected, records, journalUnavailable }
  }

  private historical(owner: string, { sourceKey, id }: ArchiveEntry): View[] {
    const records: View[] = []
    const add = (
      recordId: string,
      stage: View["stage"],
      status: View["status"],
      time: unknown,
      info: Partial<View> = {},
    ) => {
      const flags = { redacted: false, truncated: false }
      records.push({
        ...info,
        parsed: safeArticleRecordValue(info.parsed, flags),
        usage: safeArticleRecordValue(info.usage, flags),
        reason: text(info.reason),
        action: text(info.action),
        model: text(info.model),
        rule: text(info.rule),
        callId: text(info.callId),
        version: text(info.version),
        materialFingerprint: text(info.materialFingerprint),
        inputSummary: text(info.inputSummary),
        recordId: `history/${createHash("sha256").update(recordId).digest("hex").slice(0, 32)}`,
        origin: "historical",
        stage,
        status,
        timestamp: stamp(time),
        rawResponseState: "missing",
      })
    }
    const tag = this.db
      .prepare(
        `SELECT i.status,i.labels,i.fingerprint,i.updated_at,p.topic_id,p.section,p.entity_labels,
      p.event_state,p.event_evidence,p.reading_evidence,p.event_material_version,json_extract(i.payload,'$.roundupMaterial.version') AS current_material,
      json_extract(i.payload,'$.title') AS title FROM content_tag_items i LEFT JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint)
      WHERE i.owner_id=? AND i.source_key=? AND i.item_id=?`,
      )
      .get(owner, sourceKey, id)
    if (tag) {
      const status =
        tag.status === "ready"
          ? "completed"
          : tag.status === "failed"
            ? "failed"
            : tag.status === "missing"
              ? "skipped"
              : "pending"
      add("tags", "tags", status, tag.updated_at, {
        materialFingerprint: str(tag.fingerprint),
        inputSummary: str(tag.title),
        parsed: { status: tag.status, labels: json(tag.labels), entities: json(tag.entity_labels) },
        action: status === "completed" ? "已保存条目标签" : undefined,
        reason:
          status === "failed"
            ? "历史记录未保存本次失败的具体原因"
            : status === "skipped"
              ? "当前没有已完成的标签结果"
              : undefined,
      })
      if (tag.event_state) {
        const evidence = json(tag.event_evidence)
        // 旧标签回执的执行方式可能未知，只有带本地恢复标识的事件才可以这样说明。
        const recoveredLocally =
          evidence !== null &&
          typeof evidence === "object" &&
          "recovery" in evidence &&
          typeof evidence.recovery === "string"
        const stale =
          tag.event_state !== "pending" && tag.event_material_version !== tag.current_material
        const state = stale ? "pending" : tag.event_state
        add(
          "event",
          "event",
          state === "event" ? "completed" : state === "none" ? "skipped" : "pending",
          null,
          {
            materialFingerprint: str(tag.event_material_version),
            execution: !stale && state === "event" && recoveredLocally ? "local" : undefined,
            parsed: {
              state,
              topicId: tag.topic_id,
              section: tag.section,
              evidence,
              contribution: json(tag.reading_evidence),
            },
            action: state === "event" ? "已确定具体事件" : "保留原文",
            reason: stale
              ? "归属材料与当前原文版本不一致"
              : state === "pending"
                ? "事件归属待判，历史记录未保存具体原因"
                : state === "none"
                  ? "已判断为无具体事件"
                  : undefined,
          },
        )
      }
    }
    const dedupe = this.db
      .prepare(
        "SELECT seq,version,material_status FROM content_dedupe_items WHERE owner_id=? AND source_key=? AND item_id=?",
      )
      .get(owner, sourceKey, id)
    if (dedupe) {
      const group = this.dedupe.currentSameOriginalGroup(owner, sourceKey, id)
      if (group) {
        // 原帖折叠随规则、读态与手动恢复实时计算，不伪造模型调用或处理时间。
        add(`same-original/${group.postId}`, "exact_dedupe", "completed", null, {
          rule: "same-x-original",
          version: "exact-x-v1",
          parsed: group,
          action:
            group.role === "keeper"
              ? "当前作为同一 X 原帖的代表"
              : "当前作为同一 X 原帖的重复来源折叠",
          reason: "同一条 X 原帖经来源链接和当前规则核验",
        })
      }
      const pairs = this.db
        .prepare(
          `SELECT p.pair_key,p.status,p.updated_at,p.duplicate,p.keep_seq,p.hide_seq,p.confidence,p.reason,p.comparison_policy,p.roundup_protected,
        other.source_key,other.item_id,p.left_version,p.right_version FROM content_dedupe_pairs p
        LEFT JOIN content_dedupe_items other ON other.owner_id=p.owner_id AND other.seq=CASE WHEN p.left_seq=:seq THEN p.right_seq ELSE p.left_seq END
        WHERE p.owner_id=:owner AND (p.left_seq=:seq OR p.right_seq=:seq) ORDER BY p.updated_at DESC LIMIT 100`,
        )
        .all({ seq: dedupe.seq!, owner })
      for (const pair of pairs) {
        const decided = pair.status === "decided"
        add(
          `pair/${pair.pair_key}`,
          "dedupe",
          decided
            ? "completed"
            : pair.status === "failed"
              ? "failed"
              : pair.status === "incomplete"
                ? "skipped"
                : "pending",
          pair.updated_at,
          {
            version: str(pair.comparison_policy),
            reason: str(pair.reason),
            parsed: {
              status: pair.status,
              otherId: pair.item_id,
              otherSource: pair.source_key,
              duplicate: decided ? !!pair.duplicate : null,
              confidence: decided ? pair.confidence : null,
              leftVersion: pair.left_version,
              rightVersion: pair.right_version,
            },
            action: decided
              ? pair.duplicate
                ? pair.keep_seq === dedupe.seq
                  ? "比较结果选为代表原文"
                  : "比较结果判为重复"
                : "比较结果保留两篇原文"
              : undefined,
          },
        )
      }
    }
    for (const [table, related] of [
      ["content_roundup_confirmed", false],
      ["content_roundup_linked", true],
    ] as const) {
      for (const row of this.db
        .prepare(
          `SELECT r.*,l.name FROM ${table} r LEFT JOIN content_tag_labels l ON l.owner_id=r.owner_id AND l.id=r.label_id
        WHERE r.owner_id=? AND r.source_key=? AND r.item_id=? LIMIT 50`,
        )
        .all(owner, sourceKey, id))
        add(`roundup/${related}/${row.label_id}/${row.rule_key}`, "roundup", "completed", null, {
          rule: str(row.rule_key),
          materialFingerprint: str(row.fingerprint),
          parsed: { topicId: row.label_id, topic: row.name, related },
          action: related ? "保留独立原文，关联到汇总卡" : "已确认加入汇总卡",
        })
    }
    // 旧综述只有某一版实际引用过此 ID 和来源才属于这篇原文，同窄标签不能证明入选。
    for (const row of this.db
      .prepare(
        `SELECT r.story_id,r.revision,json_extract(r.body,'$.title') AS title,
      json_extract(r.body,'$.updatedAt') AS time FROM content_story_revisions r
      WHERE r.owner_id=? AND instr(r.body,?)>0 AND EXISTS (SELECT 1 FROM json_each(r.body,'$.sources') s
        WHERE json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.sourceKey')=?) ORDER BY r.revision DESC LIMIT 32`,
      )
      .all(owner, JSON.stringify(id), id, sourceKey))
      add(`story/${row.story_id}/${row.revision}`, "story", "completed", row.time, {
        version: String(row.revision),
        parsed: { storyId: row.story_id, title: row.title },
        action: "此版综述引用了原文",
      })
    this.legacyProcessing(sourceKey, id, add)
    return records
  }

  private legacyProcessing(
    source: string,
    id: string,
    add: (
      key: string,
      stage: View["stage"],
      status: View["status"],
      time: unknown,
      info?: Partial<View>,
    ) => void,
  ) {
    // 单篇处理队列的“待处理”与标签、汇总各自独立；允许重试或版本被替换时逐次查看。
    const inputs = this.db
      .prepare(
        `SELECT i.seq,i.content_version,i.release_version,i.generation,i.status,i.current,i.received_at,d.id,d.body,d.created_at
      FROM processing_inputs i LEFT JOIN entry_decisions d ON d.id=i.decision_id AND d.input_seq=i.seq
      WHERE i.source_key=? AND i.item_id=? ORDER BY i.seq DESC LIMIT 32`,
      )
      .all(source, id)
    // 旧规则的精确去重带本地执行器型号，旧版内容池中无法判定执行器的记录另用“去重比较”。
    const legacyPairs = this.db
      .prepare(
        `SELECT * FROM processing_dedupe_decisions
      WHERE (keep_source_key=:source AND keep_item_id=:id) OR (hide_source_key=:source AND hide_item_id=:id)
      ORDER BY created_at DESC LIMIT 50`,
      )
      .all({ source, id })
    for (const p of legacyPairs) {
      const keeper = p.keep_source_key === source && p.keep_item_id === id
      const exact = p.provider === "local" && p.model === "exact-content-v1"
      add(
        `legacy-pair/${p.pair_key}/${p.config_fingerprint}`,
        exact ? "exact_dedupe" : "dedupe",
        "completed",
        p.created_at,
        {
          model: str(p.model),
          rule: str(p.rule_id),
          version: str(p.config_fingerprint),
          reason: str(p.reason),
          materialFingerprint: str(keeper ? p.keep_content_version : p.hide_content_version),
          parsed: {
            duplicate: !!p.duplicate,
            confidence: p.confidence,
            otherId: keeper ? p.hide_item_id : p.keep_item_id,
            otherSource: keeper ? p.hide_source_key : p.keep_source_key,
          },
          action: p.duplicate
            ? keeper
              ? "比较结果选为代表原文"
              : "比较结果判为重复"
            : "比较结果保留两篇原文",
        },
      )
    }
    if (!inputs.length) return
    const inputSeqs = JSON.stringify(inputs.map((row) => row.seq))
    for (const member of this.db
      .prepare(
        `SELECT event_id,content_version,decision_id,body FROM processing_event_members
      WHERE input_seq IN (SELECT value FROM json_each(?)) AND source_key=? AND item_id=? LIMIT 50`,
      )
      .all(inputSeqs, source, id)) {
      const evidence = json(member.body) as Record<string, unknown> | undefined
      add(`registry/${member.event_id}/${member.decision_id}`, "event", "completed", null, {
        materialFingerprint: str(member.content_version),
        parsed: { eventId: member.event_id, decisionId: member.decision_id },
        action: "旧事件库已保存关联",
        reason: str(evidence?.reason),
      })
    }
    for (const row of inputs) {
      const result = json(row.body) as Record<string, unknown> | undefined
      const resultInfo = result
        ? {
            model: str(result.model),
            durationMs: typeof result.durationMs === "number" ? result.durationMs : undefined,
            reason: str(result.reason),
            usage: result.usage,
            parsed: {
              status: result.status,
              policy: result.policy,
              xDimMatches: result.xDimMatches,
              reused: result.reused,
            },
          }
        : {}
      const status =
        row.status === "failed"
          ? "failed"
          : row.status === "skipped"
            ? "skipped"
            : result
              ? "completed"
              : "pending"
      add(
        `input/${row.seq}`,
        "filter",
        status,
        row.created_at ?? (row.status === "pending" ? row.received_at : null),
        {
          ...resultInfo,
          version: row.release_version == null ? undefined : String(row.release_version),
          materialFingerprint: str(row.content_version),
          parsed: {
            inputSeq: row.seq,
            generation: row.generation,
            current: !!row.current,
            status: row.status,
            decision: resultInfo.parsed,
          },
          action: result
            ? result.status === "hide"
              ? "已保存隐藏决定"
              : Array.isArray(result.xDimMatches) && result.xDimMatches.length
                ? "已保存虚化决定"
                : "已保存单篇处理结果"
            : undefined,
        },
      )
    }
    if (inputs.some((row) => Number(row.generation) > 0)) {
      // 同一入库序号的重试可以替换当前指针；旧决定若还存在就连同原来的代次展示。
      const prior = this.db
        .prepare(
          `SELECT d.id,d.input_seq,d.generation,d.release_version,d.created_at,d.body
        FROM entry_decisions d JOIN processing_inputs i ON d.input_seq=i.seq
        WHERE i.seq IN (SELECT value FROM json_each(?)) AND d.id IS NOT i.decision_id ORDER BY d.created_at DESC LIMIT 32`,
        )
        .all(inputSeqs)
      for (const saved of prior) {
        const old = json(saved.body) as Record<string, unknown> | undefined
        if (!old) continue
        add(`prior/${saved.id}`, "filter", "completed", saved.created_at, {
          rule: str(old.rule),
          model: str(old.model),
          version: String(saved.release_version),
          durationMs: typeof old.durationMs === "number" ? old.durationMs : undefined,
          usage: old.usage,
          reason: str(old.reason),
          parsed: {
            inputSeq: saved.input_seq,
            generation: saved.generation,
            status: old.status,
            policy: old.policy,
            current: false,
          },
          action: "已保存的早期决定",
        })
      }
    }
    const audits = this.db
      .prepare(
        `SELECT id,body FROM processing_decisions_audit WHERE input_seq IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 50`,
      )
      .all(JSON.stringify(inputs.map((row) => row.seq)))
    for (const audit of audits) {
      const a = json(audit.body) as Record<string, unknown> | undefined
      if (!a) continue
      add(
        `audit/${audit.id}`,
        "filter",
        a.status === "success" ? "completed" : a.attempted ? "failed" : "skipped",
        a.createdAt,
        {
          model: str(a.model),
          callId: str(a.requestId),
          rule: Array.isArray(a.ruleIds) ? a.ruleIds.join("、") : undefined,
          materialFingerprint: str(a.fingerprint),
          durationMs: typeof a.durationMs === "number" ? a.durationMs : undefined,
          usage: a.usage,
          reason: str(a.code),
          parsed: { mode: a.mode, purpose: a.purpose, answers: a.answers, attempted: a.attempted },
          action: "读取已保存的分类回执",
        },
      )
    }
  }
}

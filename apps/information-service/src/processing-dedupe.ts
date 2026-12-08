import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import type { ConditionSet, RuleSet } from "@follow/information-core"
import { compileInstructions, matchConditions, ruleInputFor } from "@follow/information-core"
import { z } from "zod"

import type { AIConfigStore } from "./ai-config"
import { articleDecisions, articleModel, articleRef, recordArticle } from "./article-record-capture"
import type { AutomationStore, ProcessingInput } from "./automation-store"
import type { CodexUsage, runCodexJson } from "./codex"
import { CodexRunError } from "./codex"
import { contentIdentity } from "./content-identity"
import {
  DECISIONS_CANONICAL_MODEL,
  dedupeDecisionsMode,
  defaultDecisionsSettings,
  defaultDedupeObservationSettings,
} from "./decisions-config"
import type { DecisionsDedupeAudit } from "./decisions-dedupe"
import {
  assessDecisionsDedupe,
  DECISIONS_DEDUPE_VERSION,
  decisionsDedupeEvaluation,
  observeDecisionsDedupe,
} from "./decisions-dedupe"
import type { Source, SourceEntry } from "./folo"
import type { requestDecisions } from "./openrouter-decisions"
import { processingRuleInput } from "./processing-context"
import type { ProcessingDecision } from "./processing-decision"
import type { EventRecallMetadata } from "./processing-event-recall"
import { validatedEventRecall } from "./processing-event-recall"
import type { ProcessingReadStateLookup } from "./processing-read-state"
import { inputReadState } from "./processing-read-state"
import type { ProcessingReadingStore } from "./processing-reading-store"
import type { ProcessingStateStore } from "./processing-state"
import type {
  SemanticDuplicateCandidate,
  SemanticDuplicateEntry,
  SemanticDuplicateEvaluation,
  SemanticDuplicateEvaluationStatus,
} from "./semantic-dedupe"
import {
  dedupeContentEvidence,
  dedupeUrlHost,
  evaluateSemanticDuplicateCandidates,
  getSemanticDuplicateCandidates,
  hasCompleteDedupeCoverage,
  isWithinDedupeWindow,
  MAX_SEMANTIC_DUPLICATE_CANDIDATES,
  SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
  SEMANTIC_DUPLICATE_PROMPT_VERSION,
  semanticDuplicateEvaluationStatus,
  semanticDuplicateEvaluationStatuses,
  semanticDuplicatePairKey,
  truncateDedupeDescription,
} from "./semantic-dedupe"
import { sourceText } from "./service"
import type { Store } from "./store"

// 内容关系只按实际证据和判重版本缓存；规则范围与人工恢复仍在应用阶段核验。
const relationEvaluationSchema = z
  .object({
    pairKey: z.string(),
    duplicate: z.boolean(),
    confidence: z.number().min(0).max(1),
    keepEntryId: z.string().nullable(),
    hideEntryId: z.string().nullable(),
    reason: z.string().nullable(),
    status: z.enum(["decided", "uncertain"]),
    verdict: z
      .enum([
        "equivalent",
        "first_contains_second",
        "second_contains_first",
        "different",
        "uncertain",
      ])
      .optional(),
  })
  .strict()
export type CachedDedupeRelation = {
  evaluation: SemanticDuplicateEvaluation
  model: string
  provider: string
}
export function semanticDedupeEvidenceKey(
  candidate: SemanticDuplicateCandidate,
  namespace?: string,
) {
  // 包括方向和全部模型可见字段，防止正文、标题、时间或来源变化后误用旧结论。
  return (
    createHash("sha256")
      // 召回登记变化不会改变全文比较证据，不任意清空已有肯定或否定关系。
      .update(
        JSON.stringify([
          SEMANTIC_DUPLICATE_PROMPT_VERSION,
          candidate.entries.map(
            ({
              recall: _recall,
              fullContent: _fullContent,
              fullContentComplete: _fullComplete,
              ...entry
            }) => entry,
          ),
          ...(namespace ? [namespace] : []),
        ]),
      )
      .digest("hex")
  )
}

/**
 * 语义去重的持久化与执行。
 *
 * 判定按"对"保存，读取时逐条核对正文版本与规则指纹，任何一侧正文更新、或用户改了去重
 * 规则，旧判定立即失效并被重算；这与阅读快照对决定的处理方式一致，不做原地修改。
 */
export const MAX_SEMANTIC_DEDUPE_BATCHES = 3
// 规则资格与模型提示词分开版本化：比较策略改进不能撤销正文和规则均未变化的既有折叠。
const DEDUPE_CONFIG_VERSION = 8
// 单轮最多判定的对数。预筛时多取一个，用来区分"确实没有剩余候选"与"预算刚好用尽"。
const MAX_CANDIDATES_PER_RUN = MAX_SEMANTIC_DEDUPE_BATCHES * MAX_SEMANTIC_DUPLICATE_CANDIDATES
// 漏答和无效回答冷却后最多补判一次；未知与证据不足等待输入或判重版本变化。
const MAX_DEDUPE_ATTEMPTS = 2
const DEDUPE_RETRY_COOLDOWN_MS = 60_000

export type DedupeAction = {
  ruleId: string
  when: ConditionSet
  scope: ConditionSet
  fingerprint: string
  decisionModel?: "generation" | "decisions"
}

export type DedupeDecisionView = {
  pairKey: string
  ruleId: string
  duplicate: boolean
  confidence: number
  reason: string | null
  exact: boolean
  keep: ProcessingInput | null
  hide: ProcessingInput | null
  keepReference: boolean
  status: SemanticDuplicateEvaluationStatus
  attempts: number
  // 复核资格必须区分 Decisions 与已经追加过的普通模型结果。
  model: string
  provider: string
  createdAt: string
}

const inputKey = (sourceKey: string, itemId: string) => `${sourceKey}\u0000${itemId}`

// 仅有附件数量或获取失败不能证明信息完整；缺失的媒体和引用也属于未核验事实。
export function incompleteDedupeContext(entry: SourceEntry) {
  return (
    ((entry.imageCount ?? 0) > 0 && entry.context?.images !== "complete") ||
    (entry.mediaLength ?? 0) > (entry.imageCount ?? 0) ||
    (entry.attachmentsDuration ?? 0) > 0 ||
    Object.values(entry.context ?? {}).some((state) => state !== "complete") ||
    Boolean(entry.linkedMaterials?.some((material) => material.status !== "complete"))
  )
}

/**
 * 规则指纹只包含规则身份、触发条件、参与范围与资格版本：正文之外的模型设置变化不追溯推翻既有
 * 判定，但用户改动去重规则会立刻让旧判定失效。
 */
export function dedupeConfigFingerprint(input: {
  ruleId: string
  scope: ConditionSet
  when: ConditionSet
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: DEDUPE_CONFIG_VERSION,
        ruleId: input.ruleId,
        scope: input.scope,
        when: input.when,
      }),
    )
    .digest("hex")
}

/** 只取最新一次发布的去重规则：它是用户当前意图，删除动作即等于关闭去重。 */
export function activeDedupeActions(config: RuleSet | null): DedupeAction[] {
  return (config?.rules ?? [])
    .filter((rule) => rule.enabled)
    .flatMap((rule) =>
      rule.actions
        .filter((action) => action.type === "ai_dedupe")
        .filter((action) => action.engine !== "content")
        .map((action) => ({
          fingerprint: dedupeConfigFingerprint({
            ruleId: rule.id,
            scope: action.scope,
            when: rule.when,
          }),
          ruleId: rule.id,
          ...(rule.decisionModel ? { decisionModel: rule.decisionModel } : {}),
          scope: action.scope,
          when: rule.when,
        })),
    )
}

export class ProcessingDedupeStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly inputs: (inputSeqs?: readonly number[]) => ProcessingInput[],
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS processing_dedupe_decisions (
        pair_key TEXT NOT NULL,
        config_fingerprint TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        keep_source_key TEXT NOT NULL,
        keep_item_id TEXT NOT NULL,
        keep_content_version TEXT NOT NULL,
        hide_source_key TEXT NOT NULL,
        hide_item_id TEXT NOT NULL,
        hide_content_version TEXT NOT NULL,
        duplicate INTEGER NOT NULL,
        confidence REAL NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(pair_key,config_fingerprint)
      );
      CREATE INDEX IF NOT EXISTS processing_dedupe_decisions_hide
        ON processing_dedupe_decisions(hide_source_key,hide_item_id);
      CREATE INDEX IF NOT EXISTS processing_dedupe_decisions_fingerprint
        ON processing_dedupe_decisions(config_fingerprint);
      CREATE TABLE IF NOT EXISTS processing_dedupe_relations (
        evidence_key TEXT PRIMARY KEY,
        evaluation_json TEXT NOT NULL,
        model TEXT NOT NULL,
        provider TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_dedupe_scans (
        source_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        content_version TEXT NOT NULL,
        config_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(source_key,item_id,config_fingerprint)
      );
      CREATE INDEX IF NOT EXISTS processing_dedupe_scans_fingerprint
        ON processing_dedupe_scans(config_fingerprint);
      CREATE TABLE IF NOT EXISTS processing_decisions_dedupe_observations (
        evidence_key TEXT PRIMARY KEY, trigger_id TEXT, attempted INTEGER NOT NULL,
        created_at TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS processing_decisions_dedupe_trigger
        ON processing_decisions_dedupe_observations(trigger_id,attempted);
    `)
    // 旧行没有模型输入序号/代次，无法证明仍对应当前正文，迁移后自然失效并重算。
    for (const [table, columns] of [
      [
        "processing_dedupe_decisions",
        ["keep_input_seq", "keep_generation", "hide_input_seq", "hide_generation"],
      ],
      ["processing_dedupe_scans", ["input_seq", "generation"]],
    ] as const) {
      const existing = new Set(
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((row) => String(row.name)),
      )
      for (const column of columns)
        if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`)
    }
    // 已读参考可以没有发布决定，独立记录身份以免把待处理未读误当成有效保留侧。
    const columns = db.prepare("PRAGMA table_info(processing_dedupe_decisions)").all()
    if (!columns.some((row) => row.name === "keep_reference"))
      db.exec(
        "ALTER TABLE processing_dedupe_decisions ADD COLUMN keep_reference INTEGER NOT NULL DEFAULT 0",
      )
    if (!columns.some((row) => row.name === "evaluation_status"))
      db.exec(
        "ALTER TABLE processing_dedupe_decisions ADD COLUMN evaluation_status TEXT NOT NULL DEFAULT 'uncertain'",
      )
    if (!columns.some((row) => row.name === "attempts"))
      db.exec(
        "ALTER TABLE processing_dedupe_decisions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1",
      )
    const scanColumns = db.prepare("PRAGMA table_info(processing_dedupe_scans)").all()
    if (!scanColumns.some((row) => row.name === "recall_watermark"))
      db.exec(
        "ALTER TABLE processing_dedupe_scans ADD COLUMN recall_watermark TEXT NOT NULL DEFAULT 'text-v1'",
      )
  }

  relation(candidate: SemanticDuplicateCandidate, namespace?: string): CachedDedupeRelation | null {
    const row = this.db
      .prepare("SELECT * FROM processing_dedupe_relations WHERE evidence_key=?")
      .get(semanticDedupeEvidenceKey(candidate, namespace))
    if (!row) return null
    try {
      const parsed = relationEvaluationSchema.safeParse(JSON.parse(String(row.evaluation_json)))
      if (!parsed.success || parsed.data.pairKey !== candidate.pairKey) return null
      return {
        evaluation: { ...parsed.data, status: semanticDuplicateEvaluationStatus(parsed.data) },
        model: String(row.model),
        provider: String(row.provider),
      }
    } catch {
      return null
    }
  }

  saveRelation(
    candidate: SemanticDuplicateCandidate,
    relation: CachedDedupeRelation,
    namespace?: string,
  ) {
    // 异常不能绕过按规则保存的冷却/次数限制；材料不完整也不跨任务复用。
    const parsed = relationEvaluationSchema.safeParse(relation.evaluation)
    if (!parsed.success || parsed.data.pairKey !== candidate.pairKey) return
    this.db
      .prepare(
        `INSERT INTO processing_dedupe_relations(evidence_key,evaluation_json,model,provider)
      VALUES(?,?,?,?) ON CONFLICT(evidence_key) DO UPDATE SET
      evaluation_json=excluded.evaluation_json,model=excluded.model,provider=excluded.provider`,
      )
      .run(
        semanticDedupeEvidenceKey(candidate, namespace),
        JSON.stringify({ ...parsed.data, status: semanticDuplicateEvaluationStatus(parsed.data) }),
        relation.model,
        relation.provider,
      )
  }

  private currentInputs(inputSeqs: readonly number[]) {
    // 只核验关系两侧或待写入材料的当前代际，不为每个判定加载全部输入正文。
    return new Map(
      this.inputs(inputSeqs).map((input) => [inputKey(input.sourceKey, input.itemId), input]),
    )
  }

  // 输入正文、序号、发布代次及状态必须同时相同，重算或换代期间拒绝晚到结果。
  private sameInput(
    current: ProcessingInput | undefined,
    expected: ProcessingInput,
    reference = false,
  ) {
    return Boolean(
      current?.current &&
      (current.status === "succeeded" || (reference && current.status === expected.status)) &&
      current.seq === expected.seq &&
      current.generation === expected.generation &&
      current.releaseVersion === expected.releaseVersion &&
      current.contentVersion === expected.contentVersion,
    )
  }

  /** 仍然有效的判定：两侧正文版本未变，且规则指纹仍在当前生效集合内。 */
  private validDecisions(
    fingerprints: ReadonlySet<string>,
    inputs?: readonly ProcessingInput[],
  ): DedupeDecisionView[] {
    if (fingerprints.size === 0) return []
    // 先按当前规则指纹使用索引，只校验相关历史关系。
    const rows = this.db
      .prepare(
        `SELECT * FROM processing_dedupe_decisions WHERE config_fingerprint IN (${[...fingerprints].map(() => "?").join(",")})${inputs ? " AND keep_input_seq IN (SELECT value FROM json_each(?)) AND hide_input_seq IN (SELECT value FROM json_each(?))" : ""}`,
      )
      .all(
        ...fingerprints,
        ...(inputs
          ? [
              JSON.stringify(inputs.map((input) => input.seq)),
              JSON.stringify(inputs.map((input) => input.seq)),
            ]
          : []),
      )
    const byKey = inputs
      ? new Map(inputs.map((input) => [inputKey(input.sourceKey, input.itemId), input]))
      : this.currentInputs(
          rows.flatMap((row) => [Number(row.keep_input_seq), Number(row.hide_input_seq)]),
        )
    const views: DedupeDecisionView[] = []
    for (const row of rows) {
      const fingerprint = String(row.config_fingerprint)
      if (!fingerprints.has(fingerprint)) continue
      const keep = byKey.get(inputKey(String(row.keep_source_key), String(row.keep_item_id)))
      const hide = byKey.get(inputKey(String(row.hide_source_key), String(row.hide_item_id)))
      if (keep?.contentVersion !== String(row.keep_content_version)) continue
      if (hide?.contentVersion !== String(row.hide_content_version)) continue
      if (
        !keep?.current ||
        !hide?.current ||
        (keep.status !== "succeeded" && !row.keep_reference) ||
        hide.status !== "succeeded"
      )
        continue
      if (keep.seq !== Number(row.keep_input_seq) || hide.seq !== Number(row.hide_input_seq))
        continue
      if (
        keep.generation !== Number(row.keep_generation) ||
        hide.generation !== Number(row.hide_generation)
      )
        continue
      views.push({
        confidence: Number(row.confidence),
        exact: row.provider === "local" && row.model === "exact-content-v1",
        duplicate: Boolean(row.duplicate),
        hide: hide ?? null,
        keep: keep ?? null,
        keepReference: Boolean(row.keep_reference),
        status: semanticDuplicateEvaluationStatus({
          confidence: Number(row.confidence),
          status:
            semanticDuplicateEvaluationStatuses.find(
              (status) => status === row.evaluation_status,
            ) ?? "uncertain",
        }),
        attempts: Number(row.attempts),
        model: String(row.model),
        provider: String(row.provider),
        createdAt: String(row.created_at),
        pairKey: String(row.pair_key),
        reason: row.reason === null ? null : String(row.reason),
        ruleId: String(row.rule_id),
      })
    }
    return views
  }

  /** 只有明确结论才算已判定；未隐藏不等于已经证明不同。 */
  decidedPairKeys(fingerprints: ReadonlySet<string>): Set<string> {
    return new Set(
      this.validDecisions(fingerprints)
        .filter((decision) => decision.status === "decided")
        .map((decision) => decision.pairKey),
    )
  }

  /** 保留待复核状态，同时把冷却和补判次数限制在候选入口，避免反复付费。 */
  candidateExcludedPairKeys(
    fingerprints: ReadonlySet<string>,
    recheckUncertainDecisions = false,
  ): Set<string> {
    const now = Date.now()
    return new Set(
      this.validDecisions(fingerprints)
        .filter(
          (decision) =>
            !(
              recheckUncertainDecisions &&
              decision.status === "uncertain" &&
              decision.model === DECISIONS_CANONICAL_MODEL &&
              /Decisions (?:low_confidence|model_uncertain);/u.test(decision.reason ?? "")
            ) &&
            (!["missing_result", "invalid_result"].includes(decision.status) ||
              decision.attempts >= MAX_DEDUPE_ATTEMPTS ||
              Date.parse(decision.createdAt) + DEDUPE_RETRY_COOLDOWN_MS > now),
        )
        .map((decision) => decision.pairKey),
    )
  }

  unresolvedDecisions(fingerprints: ReadonlySet<string>) {
    return this.validDecisions(fingerprints).filter((decision) => decision.status !== "decided")
  }

  /** 只有已保存且版本有效的精确肯定判定才能省略后续语义候选。 */
  exactPairKeys(fingerprints: ReadonlySet<string>): ReadonlySet<string> {
    return new Set(
      this.validDecisions(fingerprints)
        .filter(
          (item) =>
            item.exact &&
            item.status === "decided" &&
            item.duplicate &&
            item.confidence >= SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
        )
        .map((item) => item.pairKey),
    )
  }

  /** 角色投影消费的合并结论：只取达到置信阈值且两侧都还在的判定。 */
  merges(fingerprints: ReadonlySet<string>, inputs?: readonly ProcessingInput[]) {
    return this.validDecisions(fingerprints, inputs)
      .filter(
        (decision) =>
          decision.duplicate &&
          decision.status === "decided" &&
          decision.confidence >= SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD &&
          decision.keep !== null &&
          decision.hide !== null &&
          decision.keep.itemId !== decision.hide.itemId,
      )
      .map((decision) => ({
        confidence: decision.confidence,
        hide: decision.hide!,
        keep: decision.keep!,
        keepReference: decision.keepReference,
        reason: decision.reason,
        ruleId: decision.ruleId,
      }))
  }

  /** 已完成整轮扫描且没有可比对象的条目，避免每轮把全库重扫一遍。 */
  settledItemIds(
    fingerprints: ReadonlySet<string>,
    recallWatermark = "text-v1",
  ): ReadonlySet<string> {
    if (fingerprints.size === 0) return new Set()
    const settled = new Set<string>()
    const rows = this.db
      .prepare(
        `SELECT * FROM processing_dedupe_scans WHERE config_fingerprint IN (${[...fingerprints].map(() => "?").join(",")})`,
      )
      .all(...fingerprints)
    const byKey = this.currentInputs(rows.map((row) => Number(row.input_seq)))
    for (const row of rows) {
      if (!fingerprints.has(String(row.config_fingerprint))) continue
      if (row.recall_watermark !== recallWatermark) continue
      const input = byKey.get(inputKey(String(row.source_key), String(row.item_id)))
      if (
        !input?.current ||
        input.status !== "succeeded" ||
        input.contentVersion !== String(row.content_version)
      )
        continue
      if (input.seq !== Number(row.input_seq) || input.generation !== Number(row.generation))
        continue
      settled.add(input.itemId)
    }
    // 扫描可以暂时结束，但不能让扫描缓存阻断冷却后的一次补判。
    for (const decision of this.unresolvedDecisions(fingerprints)) {
      if (decision.keep) settled.delete(decision.keep.itemId)
      if (decision.hide) settled.delete(decision.hide.itemId)
    }
    return settled
  }

  /** 写入一批判定；正文、序号或代次换代期间到达的旧结果拒绝落库，也不能覆盖新判定。 */
  saveBatch(input: {
    configFingerprint: string
    ruleId: string
    provider: string
    model: string
    decisions: Array<{
      candidate: SemanticDuplicateCandidate
      evaluation: SemanticDuplicateEvaluation
      keep: ProcessingInput
      hide: ProcessingInput
      keepReference?: boolean
    }>
  }) {
    const saved = new Set<string>()
    if (input.decisions.length === 0) return saved
    const now = new Date().toISOString()
    const byKey = this.currentInputs(
      input.decisions.flatMap((item) => [item.keep.seq, item.hide.seq]),
    )
    const previous = new Map(
      this.validDecisions(new Set([input.configFingerprint])).map((decision) => [
        decision.pairKey,
        decision,
      ]),
    )
    this.db.exec("SAVEPOINT dedupe_batch")
    try {
      const insert = this.db.prepare(
        `INSERT INTO processing_dedupe_decisions(
          pair_key,config_fingerprint,rule_id,provider,model,
          keep_source_key,keep_item_id,keep_content_version,
          hide_source_key,hide_item_id,hide_content_version,
          duplicate,confidence,reason,created_at,keep_input_seq,keep_generation,hide_input_seq,hide_generation,keep_reference,evaluation_status,attempts
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(pair_key,config_fingerprint) DO UPDATE SET
          rule_id=excluded.rule_id,provider=excluded.provider,model=excluded.model,
          keep_source_key=excluded.keep_source_key,keep_item_id=excluded.keep_item_id,
          keep_content_version=excluded.keep_content_version,
          hide_source_key=excluded.hide_source_key,hide_item_id=excluded.hide_item_id,
          hide_content_version=excluded.hide_content_version,
          duplicate=excluded.duplicate,confidence=excluded.confidence,reason=excluded.reason,
          created_at=excluded.created_at,keep_input_seq=excluded.keep_input_seq,
          keep_generation=excluded.keep_generation,hide_input_seq=excluded.hide_input_seq,
          hide_generation=excluded.hide_generation,keep_reference=excluded.keep_reference,
          evaluation_status=excluded.evaluation_status,attempts=excluded.attempts`,
      )
      for (const item of input.decisions) {
        if (
          item.keep.itemId === item.hide.itemId ||
          item.keep.seq === item.hide.seq ||
          !this.sameInput(
            byKey.get(inputKey(item.keep.sourceKey, item.keep.itemId)),
            item.keep,
            item.keepReference,
          ) ||
          !this.sameInput(byKey.get(inputKey(item.hide.sourceKey, item.hide.itemId)), item.hide)
        )
          continue
        const { keep, hide } = item
        insert.run(
          item.candidate.pairKey,
          input.configFingerprint,
          input.ruleId,
          input.provider,
          input.model,
          keep.sourceKey,
          keep.itemId,
          keep.contentVersion,
          hide.sourceKey,
          hide.itemId,
          hide.contentVersion,
          Number(item.evaluation.duplicate),
          item.evaluation.confidence,
          item.evaluation.reason ?? null,
          now,
          keep.seq,
          keep.generation,
          hide.seq,
          hide.generation,
          Number(item.keepReference ?? false),
          semanticDuplicateEvaluationStatus(item.evaluation),
          (previous.get(item.candidate.pairKey)?.attempts ?? 0) + 1,
        )
        saved.add(item.candidate.pairKey)
      }
      this.db.exec("RELEASE dedupe_batch")
    } catch (error) {
      this.db.exec("ROLLBACK TO dedupe_batch; RELEASE dedupe_batch")
      throw error
    }

    return saved
  }

  /** 登记"这些条目已完成整轮扫描且无可比对象"，下一轮不再重复预筛。 */
  markScanned(configFingerprint: string, inputs: ProcessingInput[], recallWatermark = "text-v1") {
    if (inputs.length === 0) return
    const now = new Date().toISOString()
    const byKey = this.currentInputs(inputs.map((input) => input.seq))
    this.db.exec("SAVEPOINT dedupe_scans")
    try {
      const insert = this.db.prepare(
        `INSERT INTO processing_dedupe_scans(source_key,item_id,content_version,config_fingerprint,created_at,input_seq,generation,recall_watermark)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(source_key,item_id,config_fingerprint) DO UPDATE SET
           content_version=excluded.content_version,created_at=excluded.created_at,input_seq=excluded.input_seq,generation=excluded.generation,recall_watermark=excluded.recall_watermark`,
      )
      for (const item of inputs) {
        const current = byKey.get(inputKey(item.sourceKey, item.itemId))
        if (!this.sameInput(current, item)) continue
        insert.run(
          item.sourceKey,
          item.itemId,
          item.contentVersion,
          configFingerprint,
          now,
          item.seq,
          item.generation,
          recallWatermark,
        )
      }
      this.db.exec("RELEASE dedupe_scans")
    } catch (error) {
      this.db.exec("ROLLBACK TO dedupe_scans; RELEASE dedupe_scans")
      throw error
    }
  }

  decisionsObservation(key: string): DecisionsDedupeAudit | null {
    const row = this.db
      .prepare("SELECT body FROM processing_decisions_dedupe_observations WHERE evidence_key=?")
      .get(key)
    return row ? (JSON.parse(String(row.body)) as DecisionsDedupeAudit) : null
  }

  // 仅查找同一正文代际的成功回答；旧文、未知计费失败和不同协议不能作为重算依据。
  savedDecisionsAnswer(pairKey: string, inputs: readonly ProcessingInput[]) {
    const rows = this.db
      .prepare(
        "SELECT body FROM processing_decisions_dedupe_observations WHERE attempted=1 AND json_extract(body,'$.pairKey')=? ORDER BY created_at DESC",
      )
      .all(pairKey)
    for (const row of rows) {
      const audit = JSON.parse(String(row.body)) as DecisionsDedupeAudit
      if (
        audit.model !== DECISIONS_CANONICAL_MODEL ||
        audit.protocolVersion !== DECISIONS_DEDUPE_VERSION ||
        !audit.answers ||
        !audit.assessment ||
        audit.inputs.length !== 2
      )
        continue
      if (
        inputs.length === 2 &&
        inputs.every((input) =>
          audit.inputs.some(
            (saved) =>
              saved.seq === input.seq &&
              saved.generation === input.generation &&
              saved.contentVersion === input.contentVersion &&
              saved.itemId === input.itemId,
          ),
        )
      )
        return audit
    }
    return null
  }

  recordDecisionsObservation(audit: DecisionsDedupeAudit) {
    this.db
      .prepare(
        "INSERT INTO processing_decisions_dedupe_observations VALUES(?,?,?,?,?) ON CONFLICT(evidence_key) DO UPDATE SET trigger_id=excluded.trigger_id,attempted=excluded.attempted,created_at=excluded.created_at,body=excluded.body",
      )
      .run(
        audit.evidenceKey,
        audit.triggerId,
        Number(audit.attempted),
        audit.createdAt,
        JSON.stringify(audit),
      )
  }

  decisionsObservationAttempts(triggerId: string) {
    return Number(
      this.db
        .prepare(
          "SELECT COUNT(*) AS total FROM processing_decisions_dedupe_observations WHERE trigger_id=? AND attempted=1",
        )
        .get(triggerId)!.total,
    )
  }

  decisionsObservations() {
    return this.db
      .prepare(
        "SELECT body FROM processing_decisions_dedupe_observations ORDER BY created_at DESC,evidence_key LIMIT 100",
      )
      .all()
      .map((row) => JSON.parse(String(row.body)) as DecisionsDedupeAudit)
  }
}

export type SemanticDedupeRunResult = {
  batches: number
  candidates: number
  duplicates: number
  exactDuplicates: number
  /** 本轮预算用尽后仍未判定的候选对数；预算用尽时只知"还剩至少一对"，因此是下限。 */
  pending: number
  /** 没有明确结论的关系另行报告，不把暂时停止付费显示成判定完成。 */
  unresolved: number
  /** 应用关系的来源分开统计，共享请求用量仍归原单篇报告。 */
  sharedComparisons: number
  relationCacheHits: number
  dedicatedComparisons: number
  /** 缺少供应商用量时保留未知，已知用量合计不能冒充全部费用。 */
  unknownUsageRequests: number
  usage: CodexUsage
  decisionsObservationError?: "audit_unavailable"
  decisionsRequests?: number
}

export type SemanticDedupeStore = {
  ownerId?: string | null
  contentTags?: Pick<Store["contentTags"], "articleRecord">
  entry?: ProcessingReadStateLookup
  sourceSync?: Store["sourceSync"]
  subscriptionTags?: Store["subscriptionTags"]
  automation: AutomationStore
  processingState: ProcessingStateStore
  dedupe: ProcessingDedupeStore
  sources: () => Source[]
  reading: Pick<ProcessingReadingStore, "representedInputSeqs">
  /** 已有当前登记/分析结果提供召回，准备过程不调用模型、不扩展读取范围。 */
  eventRecall?: (input: ProcessingInput, decision?: ProcessingDecision) => EventRecallMetadata
}

export type SemanticDedupePreparationOptions = {
  store: SemanticDedupeStore
  /** 显式历史修复限定全部比较材料，禁止把未选择的历史条目折叠到所选条目。 */
  inputSeqs?: readonly number[]
  targets?: readonly { sourceKey: string; itemId: string }[]
  sourceKeys?: readonly string[]
  /** 同一任务的固定截止时间，已读参考仅接受此前 24 小时发布的缓存材料。 */
  cutoffAt?: string
  /** 单篇统一批次可在发布决定前用已冻结且完整的输入准备相同候选。 */
  pendingInputs?: readonly ProcessingInput[]
  /** 前置同文阶段只分组复用分析；待定标签策略不能阻塞分组，也不授权提前隐藏。 */
  exactOnly?: boolean
  /** 用户明确选择的历史修复只复用这些已保存条目，保留原有读态；后台默认不隐藏已读。 */
  cachedReadInputSeqs?: readonly number[]
  // 显式启用复核后只恢复成功但低置信的 Decisions 对；生成复核结果不再次恢复。
  recheckUncertainDecisions?: boolean
}

export type DedupeParticipant = {
  entry: SemanticDuplicateEntry
  input: ProcessingInput
  readReference: boolean
  /** 比较开始时的真实读态，用于拒绝调用期间发生读态变化的晚到结果。 */
  readAtPreparation?: boolean
}

export type PreparedSemanticDedupe = {
  action: DedupeAction
  participants: DedupeParticipant[]
  targetItemIds: ReadonlySet<string>
  candidates: SemanticDuplicateCandidate[]
  recallWatermark: string
  exact: ReturnType<typeof exactDuplicateDecisions>
}

export type PreparedDedupeEvaluation = {
  configFingerprint: string
  pairKey: string
  evaluation: SemanticDuplicateEvaluation
  model: string
  provider: string
  inputs: readonly Pick<
    ProcessingInput,
    "seq" | "generation" | "contentVersion" | "sourceKey" | "itemId"
  >[]
}

/** 单篇处理和角色发布共用预筛，避免两条管线对同一对原文分别调用模型。 */
export function prepareSemanticDedupe(
  options: SemanticDedupePreparationOptions,
): PreparedSemanticDedupe[] {
  const releases = options.store.automation.releases()
  const latest = releases.length > 0 ? options.store.automation.release(releases[0]!.version) : null
  const actions = activeDedupeActions(latest)
  if (!latest || actions.length === 0) return []
  const overrides = new Map(
    options.store.processingState.overrides().map((item) => [item.inputSeq, item.mode]),
  )
  const sources = new Map(options.store.sources().map((source) => [source.key, source]))
  const represented = options.store.reading.representedInputSeqs()
  const pending = new Set(options.pendingInputs?.map((input) => input.seq))
  const cachedReadInputs = new Set(options.cachedReadInputSeqs ?? [])
  const scopedSources = options.sourceKeys === undefined ? null : new Set(options.sourceKeys)
  const cutoff = Date.parse(options.cutoffAt ?? new Date().toISOString())
  const currentEntry = options.store.entry?.bind(options.store)
  const contextStore =
    options.store.sourceSync && options.store.subscriptionTags
      ? {
          sourceSync: options.store.sourceSync,
          subscriptionTags: options.store.subscriptionTags,
          sources: options.store.sources.bind(options.store),
        }
      : null
  return actions.map((action) => {
    const participants: DedupeParticipant[] = []
    // 显式修复范围直接下推到输入查询，避免先加载全库正文再丢弃范围外材料。
    for (const input of options.store.automation.scanInputs(
      options.inputSeqs,
      options.sourceKeys,
    )) {
      const source = sources.get(input.sourceKey)
      if (!input.current || !source || represented.has(input.seq)) continue
      if (scopedSources && !scopedSources.has(input.sourceKey)) continue
      if ((overrides.get(input.seq) ?? "automatic") !== "automatic" || !input.body.title) continue
      const read = inputReadState(input, currentEntry)
      if (read === null) continue
      const readReference = read === true && !cachedReadInputs.has(input.seq)
      const at = Date.parse(input.body.publishedAt)
      if (
        readReference &&
        (!Number.isFinite(cutoff) ||
          !Number.isFinite(at) ||
          at > cutoff ||
          at < cutoff - 24 * 60 * 60 * 1000)
      )
        continue
      // 筛选后逐条读取有效决定，不同时保留全库分析、证据与工具输出导致堆内存耗尽。
      const decision = options.store.processingState.published([input.seq])[0]?.decision
      if (decision && (decision.status !== "keep" || decision.policy.standalone !== "auto"))
        continue
      if (!readReference && !decision && !pending.has(input.seq)) continue
      // 参考只读已有完整缓存，不获取详情、不补读正文，也不领取或发布已读输入。
      if (
        (readReference || !decision) &&
        options.store.processingState.material(input) !== "complete"
      )
        continue
      let context = decision?.context
      if (!context) {
        if (!contextStore) continue
        const text = sourceText(input.body.content ?? "")
        if (!text) continue
        context = processingRuleInput(contextStore, input.sourceKey, input.body, text, true)
      }
      // 已读仅作为范围参考，日常未读触发条件不应阻断同一范围内的历史事实核对。
      const matchContext = ruleInputFor(
        action.ruleId,
        readReference ? { ...context, read: false } : context,
      )
      const instructions = compileInstructions(latest, matchContext)
      if (
        (!options.exactOnly && instructions.blocksFinalPresentation) ||
        (instructions.policy.standalone && instructions.policy.standalone !== "auto")
      )
        continue
      if (
        matchConditions(action.when, matchContext).state !== "match" ||
        matchConditions(action.scope, matchContext).state !== "match"
      )
        continue
      const evidence = dedupeContentEvidence(input.body.content)
      // 正文完整不代表整个条目完整，附件/引用未核验时保持待补，不允许语义隐藏。
      const contextComplete = !incompleteDedupeContext(input.body)
      const textContentComplete = evidence.contentComplete
      evidence.contentComplete &&= contextComplete
      if (evidence.fullContentComplete) evidence.fullContentComplete &&= contextComplete
      if (readReference && !evidence.contentComplete && !evidence.fullContentComplete) continue
      const profile = decision?.semanticProfile
      const aliasGroups =
        profile?.contentVersion === input.contentVersion
          ? (profile.entities ?? [])
              .filter((entity) => entity.confidence >= 0.9)
              .map((entity) => ({
                name: entity.name,
                aliases: entity.aliases,
                kind: entity.kind,
                parentName: entity.parentName,
                quotes: entity.evidenceIds.flatMap((id) =>
                  profile.evidence[id] ? [profile.evidence[id]!] : [],
                ),
              }))
          : []
      const recall = options.store.eventRecall?.(input, decision)
      participants.push({
        entry: {
          ...evidence,
          textContentComplete,
          description: truncateDedupeDescription(input.body.description),
          itemId: input.itemId,
          originalIdentity: contentIdentity(input.body),
          contentVersion: input.contentVersion,
          publishedAt: input.body.publishedAt,
          sourceTitle: source.title,
          title: input.body.title,
          urlHost: dedupeUrlHost(input.body.url),
          ...(recall || aliasGroups.length
            ? {
                recall: {
                  eventIds: [],
                  identities: [],
                  ...recall,
                  ...(aliasGroups.length ? { aliasGroups } : {}),
                },
              }
            : {}),
        },
        input,
        readReference,
        readAtPreparation: read,
      })
    }
    // 多个来源仍分别匹配规则；同一 itemId 优先使用未读材料，参考不能冒充处理目标。
    const unique = new Map<string, DedupeParticipant>()
    for (const participant of participants) {
      const previous = unique.get(participant.input.itemId)
      if (
        !previous ||
        Number(participant.readReference) < Number(previous.readReference) ||
        (participant.readReference === previous.readReference &&
          participant.input.seq > previous.input.seq)
      )
        unique.set(participant.input.itemId, participant)
    }
    const uniqueParticipants = [...unique.values()]
    // 水位只覆盖当前合资格范围的有证据登记；迟到事件索引不能被旧文本扫描永久屏蔽。
    const recallRows = uniqueParticipants
      .flatMap(({ input, entry }) => {
        const recall = validatedEventRecall(entry)
        return recall.eventIds.length || recall.identities.length
          ? [[input.sourceKey, input.itemId, input.contentVersion, recall]]
          : []
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    const recallWatermark = recallRows.length
      ? createHash("sha256")
          .update(JSON.stringify(["event-recall-v2", recallRows]))
          .digest("hex")
      : "text-v1"
    const targetItemIds = new Set(
      participants
        .filter(
          (participant) =>
            !participant.readReference &&
            (options.targets === undefined ||
              options.targets.some(
                (target) =>
                  target.sourceKey === participant.input.sourceKey &&
                  target.itemId === participant.input.itemId,
              )),
        )
        .map((participant) => participant.input.itemId),
    )
    const fingerprints = new Set([action.fingerprint])
    // 共享分析前排除本地严格同文，避免语义预筛先枚举注定被折叠的材料。
    const exact = exactDuplicateDecisions(uniqueParticipants)
    const exactHidden = new Set(exact.map((item) => item.hide.itemId))
    const candidates = options.exactOnly
      ? []
      : dedupeCandidates(
          uniqueParticipants.filter((item) => !exactHidden.has(item.input.itemId)),
          targetItemIds,
          options.store.dedupe.candidateExcludedPairKeys(
            fingerprints,
            options.recheckUncertainDecisions,
          ),
          options.store.dedupe.settledItemIds(fingerprints, recallWatermark),
        )
    return {
      action,
      candidates,
      exact,
      participants: uniqueParticipants,
      targetItemIds,
      recallWatermark,
    }
  })
}

function dedupeCandidates(
  participants: DedupeParticipant[],
  targets: ReadonlySet<string>,
  decided: ReadonlySet<string>,
  settled?: ReadonlySet<string>,
) {
  return getSemanticDuplicateCandidates(
    participants.map((participant) => participant.entry),
    {
      decidedPairKeys: decided,
      maxCandidates: MAX_CANDIDATES_PER_RUN + 1,
      // 旧未读条目可能已登记扫描，变为已读参考后必须允许新材料重新核对。
      settledItemIds: participants.some((participant) => participant.readReference)
        ? undefined
        : settled,
      // 至少一侧是当前未读目标，在预筛额度之前排除所有已读之间的比较。
      targetItemIds: targets,
    },
  )
}

/** 发布已有统一批次的判定；未提供统一结果时仍支持独立的去重执行。 */
export async function runSemanticDedupe(
  options: SemanticDedupePreparationOptions & {
    aiConfig: AIConfigStore
    runtimeDir: string
    signal: AbortSignal
    execute?: typeof runCodexJson
    decisionsExecute?: typeof requestDecisions
    /** 小批结算共享整轮剩余付费预算，不能把每次结算当作新的一轮额度。 */
    maxBatches?: number
    /** 先消费统一批次已有结果，缺失或换代的候选仍按正常预算判定。 */
    preparedEvaluations?: readonly PreparedDedupeEvaluation[]
    /** 单篇批次内部可只发布已有结果，把其他候选留给任务尾部。 */
    preparedOnly?: boolean
    triggerId?: string
    // 单次显式修复可复核所选候选，不修改用户保存的自动运行开关。
    recheckUncertainOnce?: boolean
  },
): Promise<SemanticDedupeRunResult> {
  const result: SemanticDedupeRunResult = {
    batches: 0,
    candidates: 0,
    duplicates: 0,
    exactDuplicates: 0,
    pending: 0,
    unresolved: 0,
    sharedComparisons: 0,
    relationCacheHits: 0,
    dedicatedComparisons: 0,
    unknownUsageRequests: 0,
    usage: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 },
  }
  const initialConfig = await options.aiConfig.read()
  const generationFallback =
    options.recheckUncertainOnce === true ||
    initialConfig.decisions?.dedupeObservation?.generationFallback === true
  const plans = prepareSemanticDedupe({ ...options, recheckUncertainDecisions: generationFallback })
  const taskRelations = new Map<string, CachedDedupeRelation>()
  const observationBudget = { attempts: 0 }
  const sink = options.store.contentTags?.articleRecord
  const owner = sink && options.store.ownerId
  // 通过原代际守卫接受的关系才可称作已应用。规则重算、共享结果和独立调用都走同一入口。
  const save = (batch: Parameters<ProcessingDedupeStore["saveBatch"]>[0]) => {
    const saved = options.store.dedupe.saveBatch(batch)
    if (owner)
      for (const item of batch.decisions)
        recordArticle(sink, owner, () => {
          const applied = saved.has(item.candidate.pairKey)
          const state = semanticDuplicateEvaluationStatus(item.evaluation)
          return {
            stage: batch.model === "exact-content-v1" ? "exact_dedupe" : "semantic_dedupe",
            status:
              !applied || state === "incomplete" || state === "uncertain"
                ? "skipped"
                : state === "decided"
                  ? "completed"
                  : "failed",
            rule: batch.ruleId,
            version: batch.configFingerprint,
            batchId: options.triggerId,
            model: batch.model,
            refs: [item.keep, item.hide].map((input) =>
              articleRef(input.body, input.contentVersion),
            ),
            action: !applied
              ? "来源版本或代次已变，本次未应用"
              : item.evaluation.duplicate
                ? "已记录重复关系"
                : "保留双方原文",
            parsed: { pairKey: item.candidate.pairKey, applied, evaluation: item.evaluation },
            reason: item.evaluation.reason ?? undefined,
          }
        })
    return saved
  }
  for (const plan of plans) {
    const { action, participants, targetItemIds } = plan
    if (options.signal.aborted) break
    const fingerprints = new Set([action.fingerprint])
    // 降低门槛后，旧的低置信终态不能永久阻止去重；在当前范围内直接重算成功回答。
    const threshold = initialConfig.decisions?.threshold
    if (
      initialConfig.decisions?.enabled &&
      threshold !== undefined &&
      dedupeDecisionsMode(initialConfig.decisions, action.decisionModel) === "apply"
    ) {
      const bySeq = new Map(participants.map((participant) => [participant.input.seq, participant]))
      for (const previous of options.store.dedupe.unresolvedDecisions(fingerprints)) {
        if (previous.model !== DECISIONS_CANONICAL_MODEL || !previous.keep || !previous.hide)
          continue
        const keep = bySeq.get(previous.keep.seq)
        const hide = bySeq.get(previous.hide.seq)
        if (
          !keep ||
          !hide ||
          (!targetItemIds.has(keep.input.itemId) && !targetItemIds.has(hide.input.itemId))
        )
          continue
        const audit = options.store.dedupe.savedDecisionsAnswer(previous.pairKey, [
          keep.input,
          hide.input,
        ])
        if (!audit || threshold >= audit.threshold) continue
        const first = bySeq.get(audit.inputs[0]!.seq)
        const second = bySeq.get(audit.inputs[1]!.seq)
        if (
          !first ||
          !second ||
          ![first, second].every(
            (participant) =>
              participant.entry.contentComplete || participant.entry.fullContentComplete,
          )
        )
          continue
        const candidate = getSemanticDuplicateCandidates([first.entry, second.entry], {
          maxCandidates: 1,
        })[0]
        if (!candidate) continue
        // first/second 的包含方向绑定原始请求顺序，不能随当前保留侧交换。
        candidate.entries = [first.entry, second.entry]
        const reassessed = assessDecisionsDedupe(audit.answers!, threshold)
        if (reassessed.code) continue
        const evaluation = decisionsDedupeEvaluation(candidate, {
          ...audit,
          assessment: reassessed,
          threshold,
          code: null,
        })
        const keeper = [first, second].find(
          (item) => item.input.itemId === (evaluation.keepEntryId ?? candidate.keepEntryId),
        )!
        const hidden = [first, second].find((item) => item !== keeper)!
        if (
          hidden.readReference ||
          (evaluation.duplicate &&
            !hasCompleteDedupeCoverage(candidate, keeper.entry.itemId, hidden.entry.itemId))
        )
          continue
        const saved = save({
          configFingerprint: action.fingerprint,
          ruleId: action.ruleId,
          provider: audit.provider ?? "OpenAI",
          model: audit.model!,
          decisions: [
            {
              candidate,
              evaluation: {
                ...evaluation,
                reason: `${evaluation.reason} 按当前门槛 ${threshold} 复用原回答（原门槛 ${audit.threshold}），无新增模型调用。`,
              },
              keep: keeper.input,
              hide: hidden.input,
              keepReference: keeper.readReference,
            },
          ],
        })
        result.candidates += saved.size
        result.relationCacheHits += saved.size
        if (evaluation.duplicate) result.duplicates += saved.size
      }
    }
    const decided = options.store.dedupe.candidateExcludedPairKeys(fingerprints, generationFallback)
    const settled = options.store.dedupe.settledItemIds(fingerprints, plan.recallWatermark)
    if (targetItemIds?.size === 0 || participants.length < 2) continue
    const entries = [...participants].sort(
      (left, right) =>
        Date.parse(right.input.body.publishedAt) - Date.parse(left.input.body.publishedAt),
    )
    // 严格同一原文先本地判定；仅记录关系，所有来源和正文仍保存在原表中。
    const exact = plan.exact
    const exactSaved = save({
      configFingerprint: action.fingerprint,
      ruleId: action.ruleId,
      provider: "local",
      model: "exact-content-v1",
      decisions: exact.filter(
        (item) =>
          !decided.has(item.candidate.pairKey) &&
          (!targetItemIds ||
            targetItemIds.has(item.keep.itemId) ||
            targetItemIds.has(item.hide.itemId)),
      ),
    })
    result.duplicates += exactSaved.size
    result.exactDuplicates += exactSaved.size
    for (const pairKey of exactSaved) decided.add(pairKey)
    const validExact = options.store.dedupe.exactPairKeys(fingerprints)
    const exactHidden = new Set(
      exact
        .filter((item) => validExact.has(item.candidate.pairKey))
        .map((item) => item.hide.itemId),
    )
    const semanticEntries = entries.filter((item) => !exactHidden.has(item.input.itemId))
    const candidates = dedupeCandidates(semanticEntries, targetItemIds, decided, settled)
    result.candidates += candidates.length
    if (candidates.length === 0) {
      // 只有整轮确实无可比对象才算"扫完"，否则留待下一轮继续消化剩余候选。
      options.store.dedupe.markScanned(
        action.fingerprint,
        entries
          .filter((participant) => !targetItemIds || targetItemIds.has(participant.input.itemId))
          .map((participant) => participant.input),
        plan.recallWatermark,
      )
      continue
    }
    const entryByItemId = new Map(
      entries.map((participant) => [participant.entry.itemId, participant]),
    )
    const captureExecute = (sent: SemanticDuplicateCandidate[], execute: typeof runCodexJson) =>
      owner
        ? articleModel(
            sink,
            owner,
            () => ({
              stage: "semantic_dedupe",
              rule: action.ruleId,
              batchId: options.triggerId,
              version: String(SEMANTIC_DUPLICATE_PROMPT_VERSION),
              inputSummary: sent.map((pair) => pair.pairKey).join("、"),
              refs: [
                ...new Set(sent.flatMap((pair) => pair.entries.map((entry) => entry.itemId))),
              ].flatMap((id) => {
                const input = entryByItemId.get(id)?.input
                return input ? [articleRef(input.body, input.contentVersion)] : []
              }),
            }),
            execute,
          )
        : execute
    const isCurrent = (candidate: SemanticDuplicateCandidate) =>
      activeDedupeActions(options.store.automation.effective().config).some(
        (current) =>
          current.fingerprint === action.fingerprint &&
          current.decisionModel === action.decisionModel,
      ) &&
      candidate.entries.every((entry) => {
        const participant = entryByItemId.get(entry.itemId)
        if (!participant) return false
        if (
          options.store.processingState
            .overrides()
            .some(
              (override) =>
                override.inputSeq === participant.input.seq && override.mode !== "automatic",
            )
        )
          return false
        const current = options.store.automation.inputs([participant.input.seq])[0]
        return (
          current?.current &&
          current.generation === participant.input.generation &&
          current.contentVersion === participant.input.contentVersion &&
          inputReadState(current, options.store.entry?.bind(options.store)) ===
            (participant.readAtPreparation ?? participant.readReference)
        )
      })
    const observeSlice = (
      selected: readonly SemanticDuplicateCandidate[],
      references: readonly (CachedDedupeRelation & { pairKey: string })[],
      mode: "observe" | "apply",
    ) =>
      observeDecisionsDedupe({
        candidates: selected,
        store: options.store.dedupe,
        readConfig: async () => {
          const config = (await options.aiConfig.read()).decisions
          return action.decisionModel === "decisions"
            ? {
                ...(config ?? defaultDecisionsSettings),
                dedupeObservation: {
                  ...(config?.dedupeObservation ?? defaultDedupeObservationSettings),
                  enabled: true,
                  mode: "apply",
                },
              }
            : config
        },
        ruleId: action.ruleId,
        configFingerprint: action.fingerprint,
        triggerId: options.triggerId,
        signal: options.signal,
        execute: options.decisionsExecute,
        captureExecute: (candidate, run) =>
          articleDecisions(
            sink,
            owner,
            () => ({
              stage: "semantic_dedupe",
              batchId: options.triggerId,
              rule: action.ruleId,
              version: String(DECISIONS_DEDUPE_VERSION),
              inputSummary: candidate.pairKey,
              refs: candidate.entries.flatMap(({ itemId }) => {
                const input = entryByItemId.get(itemId)?.input
                return input ? [articleRef(input.body, input.contentVersion)] : []
              }),
            }),
            run,
          ),
        budget: observationBudget,
        mode,
        reference: (pairKey) => references.find((item) => item.pairKey === pairKey) ?? null,
        inputs: (candidate) =>
          candidate.entries.flatMap((entry) => {
            const participant = entryByItemId.get(entry.itemId)
            return participant
              ? [
                  {
                    seq: participant.input.seq,
                    generation: participant.input.generation,
                    contentVersion: participant.input.contentVersion,
                    itemId: participant.input.itemId,
                  },
                ]
              : []
          }),
        isCurrent,
      })
    const modeConfig = await options.aiConfig.read().catch(() => null)
    const selectedMode = dedupeDecisionsMode(modeConfig?.decisions, action.decisionModel)
    const useDecisions = selectedMode === "apply"
    const namespace = useDecisions
      ? `decisions:${DECISIONS_DEDUPE_VERSION}:${DECISIONS_CANONICAL_MODEL}:${modeConfig?.decisions?.threshold ?? defaultDecisionsSettings.threshold}${generationFallback ? ":generation-recheck-v2" : ""}`
      : undefined
    for (
      let offset = 0;
      offset < candidates.length && offset < MAX_CANDIDATES_PER_RUN;
      offset += MAX_SEMANTIC_DUPLICATE_CANDIDATES
    ) {
      if (options.signal.aborted) break
      const slice = candidates.slice(
        offset,
        Math.min(offset + MAX_SEMANTIC_DUPLICATE_CANDIDATES, MAX_CANDIDATES_PER_RUN),
      )
      const preparedMatches = options.preparedEvaluations?.filter(
        (item) =>
          item.configFingerprint === action.fingerprint &&
          item.pairKey === item.evaluation.pairKey &&
          slice.some(
            (candidate) =>
              candidate.pairKey === item.pairKey &&
              candidate.entries.every((entry) => {
                const participant = entryByItemId.get(entry.itemId)
                return (
                  participant &&
                  item.inputs.some(
                    (expected) =>
                      expected.seq === participant.input.seq &&
                      expected.generation === participant.input.generation &&
                      expected.contentVersion === participant.input.contentVersion &&
                      expected.sourceKey === participant.input.sourceKey &&
                      expected.itemId === participant.input.itemId,
                  )
                )
              }),
          ),
      )
      const cached = useDecisions ? [] : preparedMatches
      const reused = slice.flatMap((candidate) => {
        if (cached?.some((item) => item.pairKey === candidate.pairKey)) return []
        const relation =
          taskRelations.get(semanticDedupeEvidenceKey(candidate, namespace)) ??
          options.store.dedupe.relation(candidate, namespace)
        // 上轮只够 Decisions 预算时，缓存的低置信回答仍要进入一次普通模型复核。
        // observeSlice 会复用原计费账本，不能为取得复核资格再次请求 Decisions。
        if (
          generationFallback &&
          relation?.model === DECISIONS_CANONICAL_MODEL &&
          relation.evaluation.status === "uncertain" &&
          /Decisions (?:low_confidence|model_uncertain);/u.test(relation.evaluation.reason ?? "")
        )
          return []
        return relation ? [{ ...relation, pairKey: candidate.pairKey }] : []
      })
      const cachedKeys = new Set([...(cached ?? []), ...reused].map((item) => item.pairKey))
      const missing = slice.filter((item) => !cachedKeys.has(item.pairKey))
      const config =
        missing.length > 0 &&
        !options.preparedOnly &&
        result.batches <
          Math.max(
            0,
            Math.min(
              MAX_SEMANTIC_DEDUPE_BATCHES,
              options.maxBatches ?? MAX_SEMANTIC_DEDUPE_BATCHES,
            ),
          )
          ? (modeConfig ?? (await options.aiConfig.read()))
          : null
      const runDecisions = async () => {
        const before = observationBudget.attempts
        const observed = await observeSlice(missing, preparedMatches ?? [], "apply").catch(() => {
          result.decisionsObservationError = "audit_unavailable"
          return { audits: [] as DecisionsDedupeAudit[], requested: [] as DecisionsDedupeAudit[] }
        })
        const usageRows = observed.requested.flatMap((audit) => (audit.usage ? [audit.usage] : []))
        return {
          executed: observationBudget.attempts > before,
          requests: observationBudget.attempts - before,
          unknownUsageRequests:
            observed.requested.filter((audit) => !audit.usage).length +
            Math.max(0, observationBudget.attempts - before - observed.requested.length),
          usage: usageRows.length
            ? {
                inputTokens: usageRows.reduce((sum, usage) => sum + usage.input_tokens, 0),
                outputTokens: usageRows.reduce((sum, usage) => sum + usage.output_tokens, 0),
                cachedInputTokens: 0,
              }
            : null,
          evaluations: missing.map((candidate) =>
            decisionsDedupeEvaluation(
              candidate,
              observed.audits.find((audit) => audit.pairKey === candidate.pairKey),
            ),
          ),
          model: observed.audits.find((audit) => audit.model)?.model ?? DECISIONS_CANONICAL_MODEL,
          provider: "OpenAI",
        }
      }
      const run = config
        ? useDecisions
          ? await runDecisions()
          : await evaluateSemanticDuplicateCandidates({
              aiConfig: config,
              candidates: missing,
              triggerId: options.triggerId,
              execute: options.execute,
              captureExecute,
              qianwen: await options.aiConfig.execution(config),
              runtimeDir: options.runtimeDir,
              signal: options.signal,
            })
        : {
            executed: false,
            usage: null,
            evaluations: [] as SemanticDuplicateEvaluation[],
            model: cached?.[0]?.model ?? "unified-entry-batch",
            provider: cached?.[0]?.provider ?? "local",
          }
      result.batches += Number(run.executed)
      result.unknownUsageRequests +=
        "unknownUsageRequests" in run
          ? run.unknownUsageRequests
          : Number(run.executed && !run.usage)
      if ("requests" in run && run.requests)
        result.decisionsRequests = (result.decisionsRequests ?? 0) + run.requests
      result.sharedComparisons += cached?.length ?? 0
      result.relationCacheHits += reused.length
      // 正文不完整的候选在本地返回，不能计作已经发给模型的比较。
      result.dedicatedComparisons += run.executed
        ? run.evaluations.filter((evaluation) => evaluation.status !== "incomplete").length
        : 0
      if (run.usage) {
        result.usage.inputTokens += run.usage.inputTokens
        result.usage.outputTokens += run.usage.outputTokens
        result.usage.cachedInputTokens += run.usage.cachedInputTokens
      }
      // A mode switch or shutdown during an awaited request invalidates publication,
      // including cached Decisions results. Keep the audit and actual usage intact.
      if (useDecisions) {
        const current = await options.aiConfig.read().catch(() => null)
        if (
          options.signal.aborted ||
          !current?.decisions?.enabled ||
          dedupeDecisionsMode(current?.decisions, action.decisionModel) !== "apply" ||
          current?.decisions?.threshold !== modeConfig?.decisions?.threshold
        )
          continue
      }
      // 只复核已成功返回的低置信结论；失败、材料不足与结果未知不能触发第二次付费。
      const recheckOrigins = new Map<string, { model: string; provider: string }>()
      if (
        config &&
        useDecisions &&
        generationFallback &&
        result.batches <
          Math.min(MAX_SEMANTIC_DEDUPE_BATCHES, options.maxBatches ?? MAX_SEMANTIC_DEDUPE_BATCHES)
      ) {
        const uncertain = missing.filter(
          (candidate) =>
            run.evaluations.some(
              (evaluation) =>
                evaluation.pairKey === candidate.pairKey &&
                evaluation.status === "uncertain" &&
                /Decisions (?:low_confidence|model_uncertain);/u.test(evaluation.reason ?? ""),
            ) &&
            candidate.entries.every((entry) => entry.contentComplete || entry.fullContentComplete),
        )
        if (uncertain.length) {
          let evaluations: SemanticDuplicateEvaluation[]
          let usage: CodexUsage | null = null
          let executed = false
          try {
            const qianwen = await options.aiConfig.execution(config)
            executed = true
            const recheck = await evaluateSemanticDuplicateCandidates({
              aiConfig: config,
              candidates: uncertain,
              triggerId: options.triggerId,
              execute: options.execute,
              captureExecute,
              qianwen,
              runtimeDir: options.runtimeDir,
              signal: options.signal,
            })
            // 复核不能借普通模型较低的默认门槛绕过用户为 Decisions 设置的阈值。
            const threshold = Math.max(
              SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
              config.decisions?.threshold ?? defaultDecisionsSettings.threshold,
            )
            evaluations = recheck.evaluations.map((evaluation) =>
              evaluation.confidence >= threshold
                ? evaluation
                : {
                    ...evaluation,
                    duplicate: false,
                    keepEntryId: null,
                    hideEntryId: null,
                    status: "uncertain",
                    verdict: "uncertain",
                    reason: `普通模型复核置信度 ${evaluation.confidence} 未达到门槛 ${threshold}，保留原文。`,
                  },
            )
            usage = recheck.usage
            executed = recheck.executed
          } catch (error) {
            usage = error instanceof CodexRunError ? error.usage : null
            // 失败也保存普通模型来源，后续不重新领取这次结果未知的付费复核。
            evaluations = uncertain.map((candidate) => ({
              pairKey: candidate.pairKey,
              duplicate: false,
              confidence: 0,
              keepEntryId: null,
              hideEntryId: null,
              status: "uncertain",
              verdict: "uncertain",
              reason: "普通模型复核失败，保留原文；结果未知时不自动重复调用。",
            }))
          }
          result.batches += Number(executed)
          result.dedicatedComparisons += executed ? uncertain.length : 0
          result.unknownUsageRequests += Number(executed && !usage)
          if (usage) {
            result.usage.inputTokens += usage.inputTokens
            result.usage.outputTokens += usage.outputTokens
            result.usage.cachedInputTokens += usage.cachedInputTokens ?? 0
          }
          const current = await options.aiConfig.read().catch(() => null)
          if (
            options.signal.aborted ||
            !current?.decisions?.enabled ||
            (options.recheckUncertainOnce !== true &&
              current.decisions.dedupeObservation?.generationFallback !== true) ||
            dedupeDecisionsMode(current.decisions, action.decisionModel) !== "apply" ||
            current.decisions.threshold !== config.decisions?.threshold
          )
            continue
          for (const evaluation of evaluations) {
            const index = run.evaluations.findIndex((item) => item.pairKey === evaluation.pairKey)
            if (index >= 0) run.evaluations[index] = evaluation
            recheckOrigins.set(evaluation.pairKey, {
              model: config.model,
              provider: config.provider,
            })
          }
        }
      }
      const decisions: Array<{
        candidate: SemanticDuplicateCandidate
        evaluation: SemanticDuplicateEvaluation
        keep: ProcessingInput
        hide: ProcessingInput
        keepReference?: boolean
        model: string
        provider: string
      }> = []
      for (const evaluation of [
        ...(cached ?? []).map((item) => item.evaluation),
        ...reused.map((item) => item.evaluation),
        ...run.evaluations,
      ]) {
        const candidate = slice.find((item) => item.pairKey === evaluation.pairKey)
        if (!candidate || (useDecisions && !isCurrent(candidate))) continue
        const origin = [...(cached ?? []), ...reused].find(
          (item) => item.pairKey === evaluation.pairKey,
        )
        const relation = {
          evaluation,
          model: origin?.model ?? recheckOrigins.get(evaluation.pairKey)?.model ?? run.model,
          provider:
            origin?.provider ?? recheckOrigins.get(evaluation.pairKey)?.provider ?? run.provider,
        }
        // 同一任务的重叠规则共用一次结果（包括异常），每条规则仍独立保存应用与重试状态。
        taskRelations.set(semanticDedupeEvidenceKey(candidate, namespace), relation)
        options.store.dedupe.saveRelation(candidate, relation, namespace)
        // 判定失效前先确认两侧仍在当前库中：正文换代期间到达的结果不再落库。
        let keep = entryByItemId.get(evaluation.keepEntryId ?? candidate.keepEntryId)
        let hide = entryByItemId.get(evaluation.hideEntryId ?? candidate.testEntryId)
        if (!keep || !hide || keep.input.seq === hide.input.seq) continue
        if (
          ![keep, hide].every((participant) =>
            candidate.entries.some((entry) => entry.itemId === participant.entry.itemId),
          )
        )
          continue
        // 调用期间读态改变时拒绝晚到结果，不能把刚读过的条目继续当作可隐藏未读。
        if (
          ![keep, hide].every(
            (participant) =>
              inputReadState(participant.input, options.store.entry?.bind(options.store)) ===
              (participant.readAtPreparation ?? participant.readReference),
          )
        )
          continue
        let resolved = evaluation
        if (
          evaluation.duplicate &&
          !hasCompleteDedupeCoverage(candidate, keep.entry.itemId, hide.entry.itemId)
        )
          resolved = { ...evaluation, duplicate: false, keepEntryId: null, hideEntryId: null }
        // 等价优先保留已读参考；未读有补充事实时只保存否定，永远不隐藏已读。
        if (resolved.duplicate && (keep.readReference || hide.readReference)) {
          if (evaluation.verdict === "equivalent" && hide.readReference) [keep, hide] = [hide, keep]
          if (hide.readReference)
            resolved = {
              ...evaluation,
              duplicate: false,
              keepEntryId: null,
              hideEntryId: null,
              reason: "未读报道包含补充事实，保留原文与已读参考。",
            }
          else
            resolved = {
              ...evaluation,
              keepEntryId: keep.entry.itemId,
              hideEntryId: hide.entry.itemId,
            }
        }
        // 否定关系也把只读参考存为保留侧，避免要求它具备不存在的成功发布状态。
        if (!resolved.duplicate && hide.readReference) [keep, hide] = [hide, keep]
        decisions.push({
          candidate,
          evaluation: resolved,
          hide: hide.input,
          keep: keep.input,
          keepReference: keep.readReference,
          model: relation.model,
          provider: relation.provider,
        })
      }
      // 统一批次和补充比较可能使用不同模型，来源按原结果逐组保存。
      const groups = new Map<string, typeof decisions>()
      for (const item of decisions) {
        const key = `${item.provider}\u0000${item.model}`
        const group = groups.get(key) ?? []
        group.push(item)
        groups.set(key, group)
      }
      const saved = new Set<string>()
      for (const group of groups.values()) {
        for (const pairKey of save({
          configFingerprint: action.fingerprint,
          decisions: group,
          model: group[0]!.model,
          provider: group[0]!.provider,
          ruleId: action.ruleId,
        }))
          saved.add(pairKey)
      }
      // 用实际接受的结果计数，换代丢弃的晚到肯定不能报告成新增合并。
      result.duplicates += decisions.filter(
        (item) =>
          saved.has(item.candidate.pairKey) &&
          item.evaluation.duplicate &&
          (!item.evaluation.status || item.evaluation.status === "decided") &&
          item.evaluation.confidence >= SEMANTIC_DUPLICATE_CONFIDENCE_THRESHOLD,
      ).length
      for (const pairKey of saved) decided.add(pairKey)
      // Shadow comparison has its own consent and budget; it never publishes a dedupe relation.
      if (
        !useDecisions &&
        !options.preparedOnly &&
        !options.signal.aborted &&
        selectedMode === "observe"
      ) {
        const references = [
          ...(cached ?? []),
          ...reused,
          ...run.evaluations.map((evaluation) => ({
            evaluation,
            pairKey: evaluation.pairKey,
            model: run.model,
            provider: run.provider,
          })),
        ]
        try {
          await observeSlice(slice, references, "observe")
        } catch {
          // Failed audit persistence must not replace or interrupt the original dedupe result.
          result.decisionsObservationError = "audit_unavailable"
        }
      }
    }
    // 每条一轮仅取一对；判完本批后重新预筛，三篇两对否定不能误认第三对已穷尽。
    const remaining = dedupeCandidates(semanticEntries, targetItemIds, decided)
    result.pending += remaining.length
    if (remaining.length === 0 && !options.signal.aborted)
      options.store.dedupe.markScanned(
        action.fingerprint,
        entries
          .filter((item) => !targetItemIds || targetItemIds.has(item.input.itemId))
          .map((item) => item.input),
        plan.recallWatermark,
      )
  }
  result.unresolved = options.store.dedupe.unresolvedDecisions(
    new Set(plans.map((plan) => plan.action.fingerprint)),
  ).length
  return result
}

/** 精确层核对完整展示载荷；跨原文还需满足时间资格，不能仅凭正文长度隐藏。 */
export function exactDuplicateDecisions(participants: DedupeParticipant[]) {
  const groups = new Map<string, DedupeParticipant[]>()
  for (const participant of participants) {
    // 不删标点、不转小写、不截断、不剥离 HTML，避免把观点、数字或正文尾部变化折叠。
    const entry = participant.input.body
    const body = entry.content?.trim()
    if (!body) continue
    // 当前来源只提供附件数量，无法证明配图或视频相同，不能走精确自动隐藏。
    if (
      (entry.imageCount ?? 0) > 0 ||
      (entry.mediaLength ?? 0) > 0 ||
      (entry.attachmentsDuration ?? 0) > 0 ||
      incompleteDedupeContext(entry)
    )
      continue
    const identity = contentIdentity(entry)
    const payloadFingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          entry.title.trim(),
          body,
          entry.description?.trim() ?? "",
          entry.author ?? null,
          entry.language ?? null,
          entry.updatedAt ?? null,
          entry.originalContent ?? null,
          entry.linkedMaterials ?? [],
        ]),
      )
      .digest("hex")
    const key =
      body.length >= 80 ? `payload:${payloadFingerprint}` : `${identity}\u0000${payloadFingerprint}`
    const group = groups.get(key)
    if (group) group.push(participant)
    else groups.set(key, [participant])
  }
  return [...groups.values()].flatMap((group) => {
    const at = (participant: DedupeParticipant) => {
      const time = Date.parse(participant.input.body.publishedAt)
      return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY
    }
    const ordered = group.sort(
      (left, right) =>
        Number(right.readReference) - Number(left.readReference) || at(left) - at(right),
    )
    const references = ordered.filter((item) => item.readReference && Number.isFinite(at(item)))
    const representatives: DedupeParticipant[] = []
    const byIdentity = new Map<string, DedupeParticipant>()
    for (const reference of ordered.filter((item) => item.readReference)) {
      const identity = contentIdentity(reference.input.body)
      if (!byIdentity.has(identity)) byIdentity.set(identity, reference)
    }
    // 二分查找当前时间窗最早的可见代表，旧时间簇不能阻挡后来的同文组。
    const withinWindow = (items: DedupeParticipant[], hide: DedupeParticipant) => {
      const time = at(hide)
      if (!Number.isFinite(time)) return undefined
      let left = 0
      let right = items.length
      while (left < right) {
        const middle = Math.floor((left + right) / 2)
        const candidateAt = at(items[middle]!)
        if (candidateAt < time && !isWithinDedupeWindow(candidateAt, time)) left = middle + 1
        else right = middle
      }
      // 同一条目不与自己建立关系；已读参考始终保留，不作为隐藏目标。
      if (items[left]?.input.itemId === hide.input.itemId) left++
      const keep = items[left]
      return keep && isWithinDedupeWindow(at(keep), time) ? keep : undefined
    }
    const decisions: Array<{
      candidate: SemanticDuplicateCandidate
      evaluation: SemanticDuplicateEvaluation
      keep: ProcessingInput
      keepReference?: boolean
      hide: ProcessingInput
    }> = []
    for (const hide of ordered.filter((item) => !item.readReference)) {
      const identity = contentIdentity(hide.input.body)
      const same = byIdentity.get(identity)
      const original = same?.input.itemId !== hide.input.itemId ? same : undefined
      // 同一原文的延迟转载沿用身份例外；跨原文优先采用窗内已读参考。
      const keep = original?.readReference
        ? original
        : (withinWindow(references, hide) ?? original ?? withinWindow(representatives, hide))
      if (!keep) {
        if (!byIdentity.has(identity)) byIdentity.set(identity, hide)
        if (Number.isFinite(at(hide))) representatives.push(hide)
        continue
      }
      decisions.push({
        candidate: {
          entries: [keep.entry, hide.entry] as [SemanticDuplicateEntry, SemanticDuplicateEntry],
          keepEntryId: keep.entry.itemId,
          testEntryId: hide.entry.itemId,
          similarity: 1,
          pairKey: semanticDuplicatePairKey(keep.entry.itemId, hide.entry.itemId),
        },
        evaluation: {
          pairKey: semanticDuplicatePairKey(keep.entry.itemId, hide.entry.itemId),
          duplicate: true,
          confidence: 1,
          status: "decided" as const,
          keepEntryId: keep.entry.itemId,
          hideEntryId: hide.entry.itemId,
          reason: "严格相同原文，保留全部来源与正文。",
        },
        keep: keep.input,
        keepReference: keep.readReference,
        hide: hide.input,
      })
    }
    return decisions
  })
}

import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"

import { contentIdentity } from "./content-identity"
import { readingView } from "./content-roundup-attention"
import type { ContentRoundup } from "./content-roundups"
import type { ContentTag } from "./content-tags"

export const contentRoundupId = (owner: string, labelId: string, ruleId: string) =>
  `ctr_${createHash("sha256")
    .update(JSON.stringify([owner, labelId, ruleId]))
    .digest("hex")
    .slice(0, 32)}`

// 只迁移已经核实等价的标签。保留其他主副标签的顺序、材料指纹和每个来源的原始读态。
function mergeMembers(db: DatabaseSync, owner: string, target: ContentTag, aliases: string[]) {
  const ids = JSON.stringify(aliases)
  const members = db
    .prepare(
      `SELECT DISTINCT m.source_key,m.item_id,t.labels FROM content_tag_members m
    JOIN content_tag_items t USING(owner_id,source_key,item_id)
    WHERE m.owner_id=? AND m.label_id IN (SELECT value FROM json_each(?))`,
    )
    .all(owner, ids)
  // 新条目的汇总归属与用于去重的细标签独立。按同一份材料版本迁移，保留小标题和实体。
  const classified = db
    .prepare(
      `SELECT t.source_key,t.item_id FROM content_tag_roundup_profiles p JOIN content_tag_items t USING(owner_id,identity_key,fingerprint)
       WHERE p.owner_id=? AND p.topic_id IN (SELECT value FROM json_each(?)) AND t.status='ready'`,
    )
    .all(owner, ids)
  db.prepare(
    "UPDATE content_tag_roundup_profiles SET topic_id=? WHERE owner_id=? AND topic_id IN (SELECT value FROM json_each(?))",
  ).run(target.id, owner, ids)
  const write = db.prepare(
    "UPDATE content_tag_items SET labels=? WHERE owner_id=? AND source_key=? AND item_id=?",
  )
  for (const member of members) {
    const labels = new Map<string, ContentTag>()
    for (const old of JSON.parse(String(member.labels)) as ContentTag[]) {
      const tag = aliases.includes(old.id) ? target : old
      labels.set(tag.id, tag)
    }
    write.run(JSON.stringify([...labels.values()]), owner, member.source_key!, member.item_id!)
  }
  // 冲突策略只作用于重复成员，让成员触发器照常推进其他阅读进程的主题版本。
  db.prepare(
    `INSERT INTO content_tag_members(owner_id,source_key,item_id,label_id,read_state,published_at)
    SELECT owner_id,source_key,item_id,?,read_state,published_at FROM content_tag_members
    WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))
    ON CONFLICT(owner_id,source_key,item_id,label_id) DO NOTHING`,
  ).run(target.id, owner, ids)
  db.prepare(
    "DELETE FROM content_tag_members WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))",
  ).run(owner, ids)
  // 旧名的召回词可找到规范标签；跨次合并直接指向最终目标，避免形成别名链。
  db.prepare(
    `INSERT OR IGNORE INTO content_tag_terms SELECT owner_id,term,? FROM content_tag_terms
    WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))`,
  ).run(target.id, owner, ids)
  db.prepare(
    "UPDATE content_tag_aliases SET canonical_id=? WHERE owner_id=? AND canonical_id IN (SELECT value FROM json_each(?))",
  ).run(target.id, owner, ids)
  db.prepare("INSERT INTO content_tag_aliases SELECT ?,value,? FROM json_each(?)").run(
    owner,
    target.id,
    ids,
  )

  // 只搬仍匹配材料的入组凭据，UPDATE 不会触发新成员的已读 outbox。
  db.prepare(
    `DELETE FROM content_roundup_confirmed AS p WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM content_tag_items t WHERE t.owner_id=p.owner_id AND t.source_key=p.source_key
      AND t.item_id=p.item_id AND t.fingerprint=p.fingerprint)`,
  ).run(owner, JSON.stringify([target.id, ...aliases]))
  db.prepare(
    "UPDATE OR IGNORE content_roundup_confirmed SET label_id=? WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))",
  ).run(target.id, owner, ids)
  db.prepare(
    "DELETE FROM content_roundup_confirmed WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))",
  ).run(owner, ids)
  // 关联分析保留原来的读态，迁移只搬仍与当前原文一致的引用。
  db.prepare(
    `INSERT OR IGNORE INTO content_roundup_linked(owner_id,label_id,rule_key,source_key,item_id,fingerprint,initial_read)
    SELECT p.owner_id,?,p.rule_key,p.source_key,p.item_id,p.fingerprint,p.initial_read FROM content_roundup_linked p
    JOIN content_tag_items t ON t.owner_id=p.owner_id AND t.source_key=p.source_key AND t.item_id=p.item_id AND t.fingerprint=p.fingerprint
    WHERE p.owner_id=? AND p.label_id IN (SELECT value FROM json_each(?))`,
  ).run(target.id, owner, ids)
  db.prepare(
    "DELETE FROM content_roundup_linked WHERE owner_id=? AND label_id IN (SELECT value FROM json_each(?))",
  ).run(owner, ids)
  return new Set(
    [...members, ...classified].map((row) => JSON.stringify([row.source_key, row.item_id])),
  ).size
}

// 旧链接只在同一账号、同一条规则内解析。合并后仍有未读资料时，保留卡片的更新提示。
function mergeReaderState(
  db: DatabaseSync,
  owner: string,
  target: string,
  aliases: string[],
  before: ReadonlyMap<string, ContentRoundup>,
  after: ContentRoundup | undefined,
) {
  const ids = JSON.stringify(aliases)
  db.prepare(
    "UPDATE content_roundup_redirects SET roundup_id=? WHERE owner_id=? AND roundup_id IN (SELECT value FROM json_each(?))",
  ).run(target, owner, ids)
  db.prepare(
    "INSERT OR REPLACE INTO content_roundup_redirects SELECT ?,value,? FROM json_each(?)",
  ).run(owner, target, ids)
  const states = db
    .prepare(
      `SELECT * FROM content_roundup_reader WHERE owner_id=?
    AND roundup_id IN (SELECT value FROM json_each(?))`,
    )
    .all(owner, JSON.stringify([target, ...aliases]))
  if (!states.length) return
  const seen = new Set<string>()
  const signals = new Set<string>()
  let readRevision = 0
  let collectedAt: string | null = null
  let collected = false
  for (const row of states) {
    const card = before.get(String(row.roundup_id))
    if (row.read_signals)
      for (const key of JSON.parse(String(row.read_signals)) as string[]) signals.add(key)
    if (card && row.read_revision && readingView(card, new Map(), row).read) {
      for (const source of card.sources) seen.add(contentIdentity(source))
    }
    readRevision ||= Number(row.read_revision)
    if (row.collected === 1) {
      collected = true
      const date = row.collected_at ? String(row.collected_at) : null
      if (date && (!collectedAt || date < collectedAt)) collectedAt = date
    }
  }
  const fullySeen = after && after.sources.every((source) => seen.has(contentIdentity(source)))
  if (!fullySeen) readRevision = 0
  if (fullySeen) {
    readRevision = after.revision
    for (const key of readingView(after, new Map()).snapshot) signals.add(key)
  }
  db.prepare(
    "INSERT OR REPLACE INTO content_roundup_reader(owner_id,roundup_id,read_revision,collected,collected_at,read_signals) VALUES(?,?,?,?,?,?)",
  ).run(
    owner,
    target,
    readRevision,
    Number(collected),
    collectedAt,
    fullySeen && signals.size ? JSON.stringify([...signals]) : null,
  )
  db.prepare(
    "DELETE FROM content_roundup_reader WHERE owner_id=? AND roundup_id IN (SELECT value FROM json_each(?))",
  ).run(owner, ids)
}

/** 在调用方的写事务内一次性合并已确认的主题，重复提交同一批别名不会重写卡片。 */
export function mergeRoundupTopics(
  db: DatabaseSync,
  owner: string,
  canonicalId: string,
  aliasIds: readonly string[],
  ruleIds: readonly string[],
  details: () => ReadonlyMap<string, ContentRoundup>,
) {
  const lookup =
    db.prepare(`SELECT l.id,l.name,a.canonical_id FROM content_tag_labels l LEFT JOIN content_tag_aliases a
    ON a.owner_id=l.owner_id AND a.label_id=l.id WHERE l.owner_id=? AND l.id=?`)
  const canonical = lookup.get(owner, canonicalId)
  if (!canonical || canonical.canonical_id) throw new Error("invalid_canonical_tag")
  const aliases = [...new Set(aliasIds)].filter((id) => {
    if (id === canonicalId) return false
    const tag = lookup.get(owner, id)
    if (!tag || (tag.canonical_id && tag.canonical_id !== canonicalId))
      throw new Error("invalid_tag_alias")
    return !tag.canonical_id
  })
  if (!aliases.length) return { aliases: 0, entries: 0 }
  const labels = JSON.stringify([canonicalId, ...aliases])
  const rules = new Set(ruleIds)
  for (const row of db
    .prepare(
      `SELECT DISTINCT rule_key FROM content_roundup_confirmed WHERE owner_id=?
    AND label_id IN (SELECT value FROM json_each(?))`,
    )
    .all(owner, labels))
    rules.add(String(row.rule_key))
  const before = details()
  const entries = mergeMembers(
    db,
    owner,
    { id: canonicalId, name: String(canonical.name) },
    aliases,
  )
  const after = details()
  for (const rule of rules) {
    const target = contentRoundupId(owner, canonicalId, rule)
    mergeReaderState(
      db,
      owner,
      target,
      aliases.map((id) => contentRoundupId(owner, id, rule)),
      before,
      after.get(target),
    )
  }
  return { aliases: aliases.length, entries }
}

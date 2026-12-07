import type { DatabaseSync } from "node:sqlite"

// 新成员必须有已核实的事件归属。旧主题用以账号和主题开头的主键定点读取凭据；来源索引用于样本反查。
export const roundupMemberRefs = `refs(owner_id,label_id,source_key,item_id,read_state,published_at,is_event,reading) AS (
  SELECT t.owner_id,p.topic_id,t.source_key,t.item_id,t.read_state,t.published_at,1,p.reading_evidence
    FROM changed c CROSS JOIN content_tag_roundup_profiles p ON p.owner_id=:owner AND p.topic_id=c.label_id
    CROSS JOIN content_tag_items t ON t.owner_id=p.owner_id AND t.identity_key=p.identity_key
      AND t.fingerprint=p.fingerprint AND t.status='ready'
    WHERE p.event_state='event' AND p.event_material_version=json_extract(t.payload,'$.roundupMaterial.version')
  UNION ALL
  SELECT DISTINCT t.owner_id,c.label_id,t.source_key,t.item_id,t.read_state,t.published_at,0,NULL
    FROM changed c CROSS JOIN content_roundup_confirmed old INDEXED BY sqlite_autoindex_content_roundup_confirmed_1 ON old.owner_id=:owner AND old.label_id=c.label_id
    JOIN content_tag_items t ON t.owner_id=old.owner_id AND t.source_key=old.source_key AND t.item_id=old.item_id
      AND t.fingerprint=old.fingerprint AND t.status='ready'
    LEFT JOIN content_tag_roundup_profiles p ON p.owner_id=t.owner_id AND p.identity_key=t.identity_key AND p.fingerprint=t.fingerprint
    WHERE p.event_state IS NULL AND (p.topic_id=c.label_id OR (p.identity_key IS NULL AND EXISTS (
      SELECT 1 FROM content_tag_members m WHERE m.owner_id=t.owner_id AND m.source_key=t.source_key
        AND m.item_id=t.item_id AND m.label_id=c.label_id)))
)`

// 试运行仅在样本获证实的事件或已发布的旧归属内取候选。
export const sampleRoundupTopics = `sample AS (
  SELECT * FROM content_tag_items WHERE owner_id=:owner AND source_key=:source AND item_id=:item AND status='ready'
), changed(label_id) AS (
  SELECT p.topic_id FROM sample t JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint)
    WHERE p.event_state='event' AND p.event_material_version=json_extract(t.payload,'$.roundupMaterial.version') AND p.topic_id IS NOT NULL
  UNION SELECT old.label_id FROM sample t JOIN content_roundup_confirmed old USING(owner_id,source_key,item_id,fingerprint)
)`

/** 将新旧归属的变更通知已有的增量投影；阅读状态始终取原文现有记录。 */
export function installRoundupClassificationChanges(db: DatabaseSync) {
  const changed = "INSERT INTO content_roundup_topics(owner_id,label_id)"
  // 外层的文章 UPSERT 会覆盖触发器的 OR REPLACE，显式指定冲突字段才能可靠地推进变更序号。
  const advance = "ON CONFLICT(owner_id,label_id) DO UPDATE SET seq=excluded.seq"
  const byVersion = (ref: string) =>
    `p.owner_id=${ref}.owner_id AND p.identity_key=${ref}.identity_key AND p.fingerprint=${ref}.fingerprint`
  const dirtyTopic = (
    ref: string,
  ) => `${changed} SELECT p.owner_id,p.topic_id FROM content_tag_roundup_profiles p
    WHERE ${byVersion(ref)} AND p.topic_id IS NOT NULL ${advance};`
  const dirtyProfile = (
    ref: string,
  ) => `${changed} SELECT ${ref}.owner_id,${ref}.topic_id WHERE ${ref}.topic_id IS NOT NULL ${advance};
    ${changed} SELECT DISTINCT m.owner_id,m.label_id FROM content_tag_items t
      JOIN content_tag_members m USING(owner_id,source_key,item_id)
      WHERE t.owner_id=${ref}.owner_id AND t.identity_key=${ref}.identity_key AND t.fingerprint=${ref}.fingerprint ${advance};`
  const dirtyEntry = (
    owner: string,
    ref: string,
    id: string,
  ) => `${changed} SELECT p.owner_id,p.topic_id
    FROM content_tag_items t JOIN content_tag_roundup_profiles p USING(owner_id,identity_key,fingerprint)
    WHERE t.owner_id=${owner} AND t.source_key=${ref}.source_key AND t.item_id=${ref}.${id} AND p.topic_id IS NOT NULL ${advance};`
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const refs = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"]
    const ref = event === "DELETE" ? "OLD" : "NEW"
    const suffix = event.toLowerCase()
    // 标签任务和阅读服务可在两个进程；切换主题、变更正文版本、Feed/List 镜像增减均需让旧卡过期。
    db.exec(`CREATE TRIGGER IF NOT EXISTS content_roundup_profile_${suffix} AFTER ${event} ON content_tag_roundup_profiles
        BEGIN ${refs.map(dirtyProfile).join("\n")} END;
      CREATE TRIGGER IF NOT EXISTS content_roundup_profile_item_${suffix} AFTER ${event} ON content_tag_items
        BEGIN ${refs.map(dirtyTopic).join("\n")} END;
      CREATE TRIGGER IF NOT EXISTS content_roundup_profile_entry_${suffix} AFTER ${event} ON entries
        BEGIN ${dirtyEntry("(SELECT value FROM metadata WHERE key='owner')", ref, "id")} END;`)
  }
  // 原文读态校准可只更新 checked_at 并触碰窄标签成员，此时主汇总也要重算资格。
  db.exec(`CREATE TRIGGER IF NOT EXISTS content_roundup_profile_read AFTER UPDATE OF read_state ON content_tag_members
    BEGIN ${dirtyEntry("NEW.owner_id", "NEW", "item_id")} END;`)
}

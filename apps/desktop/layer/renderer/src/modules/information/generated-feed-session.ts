import type { GeneratedFeedPage, GeneratedReaderItem } from "./generated-feed-client"
import { generatedItemKey, storyReadKey } from "./generated-feed-identity"

export type ReaderSession = {
  page: GeneratedFeedPage
  items: GeneratedReaderItem[]
  cursors: Array<string | undefined>
  scrollTop: number
  readChanges?: Array<[string, { read?: boolean; collected?: boolean }]>
}
const sessions = new Map<string, ReaderSession>()
let activeOwner: string | null = null

// 会话只驻留内存且按账号清空；切换原始模式或标签页不等于退出账号。
export function readerSession(owner: string | null, scope: string) {
  if (owner !== activeOwner) {
    sessions.clear()
    activeOwner = owner
  }
  const session = owner ? sessions.get(scope) : undefined
  return session ? structuredClone(session) : undefined
}
export function saveReaderSession(owner: string | null, scope: string, session: ReaderSession) {
  // 晚到旧账号的cleanup不能把activeOwner倒退，并将旧结果重新塞回缓存。
  if (!owner || owner !== activeOwner) return
  sessions.set(scope, structuredClone(session))
  // 限制历史范围的数量，避免长期阅读占用无限内存。
  if (sessions.size > 12) sessions.delete(sessions.keys().next().value!)
}

// 读态和收藏属于账号与条目，切换筛选后完成的操作仍需更新该账号的旧快照。
export function updateReaderSessions(
  owner: string,
  itemKey: string,
  state: { read?: boolean; collected?: boolean },
  story?: { storyId: string; revision: number },
) {
  if (owner !== activeOwner) return
  for (const session of sessions.values()) {
    const readKey = story && storyReadKey(story.storyId, story.revision)
    const shared = readKey ? { collected: state.collected } : state
    session.items = session.items.map((item) => {
      if (generatedItemKey(item) !== itemKey) return item
      // 汇总跨查询同步收藏，只有同一个修订同步已读。
      const read = !story || (item.kind === "story" && item.revision === story.revision)
      return {
        ...item,
        ...(shared.collected !== undefined ? { collected: shared.collected } : {}),
        ...(read && state.read !== undefined ? { read: state.read } : {}),
        ...(read && state.read === true && item.kind === "story"
          ? { hasImportantUpdate: false }
          : {}),
      }
    })
    const changes = new Map(session.readChanges ?? [])
    if (shared.collected !== undefined || !readKey)
      changes.set(itemKey, { ...changes.get(itemKey), ...shared })
    if (readKey && state.read !== undefined) changes.set(readKey, { read: state.read })
    session.readChanges = [...changes]
  }
}

/** 原生正文按真实 entryId 同步，条目经 List 和 Feed 出现时仍共享官方读态与收藏。 */
export function updateOriginalReaderSessions(
  owner: string,
  entryId: string,
  state: { read?: boolean; collected?: boolean },
) {
  if (owner !== activeOwner) return
  for (const session of sessions.values()) {
    const changes = new Map(session.readChanges ?? [])
    session.items = session.items.map((item) => {
      if (item.kind !== "entry" || item.id !== entryId) return item
      const key = generatedItemKey(item)
      changes.set(key, { ...changes.get(key), ...state })
      return { ...item, ...state }
    })
    changes.set(`original:${entryId}`, { ...changes.get(`original:${entryId}`), ...state })
    session.readChanges = [...changes]
  }
}

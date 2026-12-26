/**
 * 跨卡片共享的行级批注存储（清单第 2 项）。
 *
 * 旧实现把批注放在 `RichDiffCard` 本地 `useState`：同一文件的工具卡与回合末卡片
 * 互不可见，折叠卡片或虚拟化卸载后草稿直接丢失，也没法跨文件汇总一次发回。
 *
 * 这里按 `ownerKey`（reviewItemKey）聚合持久化到 localStorage，并通过版本订阅
 * 让工具卡、回合末变更卡、右栏「变更审阅」页实时共享同一份批注草稿。
 */

export interface InlineComment {
  id: string
  label: string
  text: string
}

export interface SessionInlineComment {
  ownerKey: string
  sessionId: string
  path: string
  id: string
  label: string
  text: string
}

interface OwnerBucket {
  sessionId: string
  path: string
  items: InlineComment[]
}

const STORAGE_KEY = 'wexora.diffComments.v1'
const MAX_BUCKETS = 200
const MAX_ITEMS_PER_BUCKET = 50

const buckets = new Map<string, OwnerBucket>()
const listeners = new Set<() => void>()
let loaded = false
let version = 0

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  if (typeof localStorage === 'undefined') return
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (parsed === null || typeof parsed !== 'object') return
    for (const [key, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object') continue
      const v = value as { sessionId?: unknown; path?: unknown; items?: unknown }
      if (typeof v.sessionId !== 'string' || typeof v.path !== 'string' || !Array.isArray(v.items)) continue
      const items = v.items
        .filter(
          (it): it is InlineComment =>
            it !== null && typeof it === 'object' && typeof (it as InlineComment).id === 'string' && typeof (it as InlineComment).text === 'string',
        )
        .map((it) => ({ id: it.id, label: String(it.label ?? ''), text: it.text }))
        .filter((it) => it.text.trim().length > 0)
      if (items.length > 0) buckets.set(key, { sessionId: v.sessionId, path: v.path, items })
    }
  } catch {
    /* 损坏缓存忽略 */
  }
}

function persist(): void {
  if (typeof localStorage === 'undefined') return
  try {
    // 超容量时按插入顺序淘汰最旧桶
    while (buckets.size > MAX_BUCKETS) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(buckets)))
  } catch {
    /* 隐私模式或配额满：内存态仍然可用 */
  }
}

function bump(): void {
  version += 1
  persist()
  for (const fn of [...listeners]) fn()
}

export function getCommentsVersion(): number {
  ensureLoaded()
  return version
}

export function subscribeComments(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function listCardComments(ownerKey: string): InlineComment[] {
  ensureLoaded()
  return buckets.get(ownerKey)?.items ?? []
}

export function upsertCardComment(
  ownerKey: string,
  meta: { sessionId: string; path: string },
  comment: InlineComment,
): void {
  ensureLoaded()
  const text = comment.text.trim()
  if (text.length === 0) return
  const existing = buckets.get(ownerKey)
  // 已存在桶时刷新插入位置到最后，保证淘汰顺序大致按最近活跃
  if (existing !== undefined) buckets.delete(ownerKey)
  const prevItems = existing?.items ?? []
  const rest = prevItems.filter((c) => c.id !== comment.id)
  const items = [...rest, { id: comment.id, label: comment.label, text }].slice(-MAX_ITEMS_PER_BUCKET)
  buckets.set(ownerKey, { sessionId: meta.sessionId, path: meta.path, items })
  bump()
}

export function removeCardComment(ownerKey: string, id: string): void {
  ensureLoaded()
  const existing = buckets.get(ownerKey)
  if (existing === undefined) return
  const items = existing.items.filter((c) => c.id !== id)
  if (items.length === existing.items.length) return
  if (items.length === 0) buckets.delete(ownerKey)
  else buckets.set(ownerKey, { ...existing, items })
  bump()
}

export function clearCardComments(ownerKey: string): void {
  ensureLoaded()
  if (!buckets.has(ownerKey)) return
  buckets.delete(ownerKey)
  bump()
}

/** 当前会话所有未发送批注（跨卡片去重：同一 path+行号+内容只算一次）。 */
export function listSessionComments(sessionId: string): SessionInlineComment[] {
  ensureLoaded()
  const out: SessionInlineComment[] = []
  const seen = new Set<string>()
  for (const [ownerKey, bucket] of buckets.entries()) {
    if (bucket.sessionId !== sessionId) continue
    for (const item of bucket.items) {
      const dedupeKey = `${bucket.path}::${item.label}::${item.text}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      out.push({
        ownerKey,
        sessionId: bucket.sessionId,
        path: bucket.path,
        id: item.id,
        label: item.label,
        text: item.text,
      })
    }
  }
  return out
}

/**
 * 清空指定会话的全部待发批注。
 *
 * 为什么不用 listSessionComments 返回的 ownerKey+id 逐条删：汇总列表按
 * (path, label, text) 去重后只展示其中一份，逐条删会漏掉另一张卡片上的同内容
 * 重复草稿，发送后残留项又会重新冒出来。汇总栏的「发送成功清空」与「清空」
 * 语义都是清空当前会话全部待发草稿，按 sessionId 一次清干净最可靠。
 */
export function clearSessionComments(sessionId: string): void {
  ensureLoaded()
  let changed = false
  for (const [ownerKey, bucket] of buckets.entries()) {
    if (bucket.sessionId !== sessionId) continue
    buckets.delete(ownerKey)
    changed = true
  }
  if (changed) bump()
}

/**
 * Diff 审阅状态共享存储（A2）。
 *
 * 同一段文件改动可能同时出现在过程组的工具卡里和回合末的「本轮变更」卡里：
 * 在一处点「接受」或「撤销」，另一处立即同步显示状态。状态持久化到 localStorage，
 * 刷新对话后审阅标记不丢。
 */

export type DiffReviewMark = 'accepted' | 'reverted'

const STORAGE_KEY = 'wexora.diffReview.v1'
const marks = new Map<string, DiffReviewMark>()
const listeners = new Set<() => void>()
let loaded = false
let version = 0

/** 生成稳定的审阅项 key（会话 + 文件路径 + 前后内容哈希）。 */
export function reviewItemKey(sessionId: string | undefined, path: string, oldText: string | null, newText: string): string {
  const input = `${path}\u0000${oldText ?? ''}\u0000${newText}`
  let h = 5381
  for (let i = 0; i < input.length; i += 1) {
    h = ((h << 5) + h + input.charCodeAt(i)) >>> 0
  }
  return `${sessionId ?? 'default'}:${h.toString(36)}:${path.length}`
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  if (typeof localStorage === 'undefined') return
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value === 'accepted' || value === 'reverted') marks.set(key, value)
      }
    }
  } catch {
    /* 损坏缓存忽略 */
  }
}

function persist(): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(marks)))
  } catch {
    /* 容量满或隐私模式下忽略持久化，内存态仍生效 */
  }
}

export function getReviewMark(key: string): DiffReviewMark | undefined {
  ensureLoaded()
  return marks.get(key)
}

export function getReviewVersion(): number {
  return version
}

export function setReviewMark(key: string, mark: DiffReviewMark | undefined): void {
  setReviewMarksBatch([[key, mark]])
}

/** 批量写入审阅标记（如「全部标为已审」）：一次落盘、一次通知。 */
export function setReviewMarksBatch(entries: ReadonlyArray<readonly [string, DiffReviewMark | undefined]>): void {
  ensureLoaded()
  for (const [key, mark] of entries) {
    if (mark === undefined) marks.delete(key)
    else marks.set(key, mark)
  }
  version += 1
  persist()
  for (const fn of listeners) fn()
}

export function subscribeReview(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

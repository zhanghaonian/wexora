/**
 * 幂等读工具的结果缓存（P3-11）。
 *
 * 只缓存 list/glob/search/job_list/workflow_list 这类短 TTL 读操作；
 * read_file 不缓存，避免文件改后读到旧内容。TTL 默认 5s，最多 200 条。
 */
export interface CacheEntry<T> {
  value: T
  expiresAt: number
}

const MAX_ENTRIES = 200
const DEFAULT_TTL_MS = 5_000

const CACHEABLE = new Set([
  'list_dir',
  'glob',
  'search_text',
  'job_list',
  // P2-33：job_output 是实时流，缓存会让轮询拿到旧输出。
  'workflow_list',
  'workflow_status',
])

const cache = new Map<string, CacheEntry<unknown>>()
let hits = 0
let misses = 0

export function isCacheableTool(name: string): boolean {
  return CACHEABLE.has(name)
}

export function cacheKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(args)}`
}

export function cacheGet<T>(key: string): T | undefined {
  const entry = cache.get(key) as CacheEntry<T> | undefined
  if (entry === undefined) {
    misses += 1
    return undefined
  }
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key)
    misses += 1
    return undefined
  }
  hits += 1
  return entry.value
}

export function cacheSet(key: string, value: unknown, ttlMs = DEFAULT_TTL_MS): void {
  if (cache.size >= MAX_ENTRIES) {
    // 删最老的一条（Map 保持插入顺序）。
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

export function cacheClear(): number {
  const count = cache.size
  cache.clear()
  return count
}

export function cacheStats(): { entries: number; hits: number; misses: number; hitRate: number } {
  const total = hits + misses
  return {
    entries: cache.size,
    hits,
    misses,
    hitRate: total === 0 ? 0 : Math.round((hits / total) * 1000) / 1000,
  }
}

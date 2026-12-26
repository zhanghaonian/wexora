/**
 * G-5：文件观测记录（read-before-write 的 Wexora 实现）。
 *
 * 旧行为：`write_file` / `edit_file` 只检查可选的 `expected_hash` /
 * `expected_mtime`，而这两个参数模型几乎从不传——于是「先读再改」没有任何
 * 强制，模型可以凭猜测覆盖一个它从没读过的文件（框架侧对应
 * `FS_NOT_OBSERVED` / `FS_STALE`）。
 *
 * 本模块维护一张按会话隔离的观测表：
 *   - `read_file` / `stat` / `list_dir` / `view_image` 成功后 `recordObservation`；
 *   - `write_file` / `edit_file` / `apply_patch` 落盘前 `assertFresh`；
 *   - 写入成功后由调用方再 `recordObservation`（否则同一文件连写两次会被
 *     自己拦住）。
 *
 * 语义：
 *   - 目标不存在 + 从未观测 → 允许（新建文件）；
 *   - 目标存在 + 从未观测 → `FS_NOT_OBSERVED`；
 *   - 观测过，但 mtimeMs / size 变了 → `FS_STALE`；
 *   - 观测过，文件被删了 → `FS_STALE`（对 update 类写入）。
 *
 * 逃生开关：`WEXORA_FS_OBSERVATION=0` 整体关闭（发布说明里写明行为变更）。
 * 跨重启保留（框架未实现，文档 §12 G-5 的超越点）：观测表按会话写入
 * `<dataDir>/fs-observations/<sessionHash>.json`,延迟落盘、每会话最多
 * `MAX_PERSISTED` 条，进程启动后首次访问该会话时读回。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ToolError } from './urlGuard.js'
import { dataDir } from '../store/paths.js'

export interface Observation {
  exists: boolean
  mtimeMs: number
  size: number
  /** 可选：调用方给的更强签名（sha256），比对时优先于 mtime/size。 */
  hash?: string
  /** 记录时间（ms），用于淘汰。 */
  at: number
}

/** 每会话最多持久化的观测条数（超出按 at 淘汰最旧的）。 */
const MAX_PERSISTED = 2_000
/** 延迟落盘间隔（ms）。 */
const FLUSH_DEBOUNCE_MS = 2_000

const SESSION = new AsyncLocalStorage<string | undefined>()

/** 观测表：`sessionKey\0target` → 观测。 */
const TABLE = new Map<string, Observation>()
/** 每个会话已持久化的条目数（用于判断是否需要落盘）。 */
const DIRTY = new Set<string>()
const FLUSH_TIMER = new Map<string, NodeJS.Timeout>()

/** 在指定会话上下文里执行（`index.ts` 调用工具前包住）。 */
export function runWithObservationSession<T>(sessionId: string | undefined, fn: () => T): T {
  return SESSION.run(sessionId, fn)
}

/** 当前会话 id（没有时用 `global`，避免不同会话互相污染）。 */
export function currentObservationSession(): string {
  return SESSION.getStore() ?? 'global'
}

/** 观测是否启用（`WEXORA_FS_OBSERVATION=0` 关闭）。 */
export function observationEnabled(): boolean {
  const value = process.env.WEXORA_FS_OBSERVATION
  return !(value === '0' || value === 'false' || value === 'off')
}

function keyOf(sessionId: string, target: string): string {
  return `${sessionId}\u0000${path.resolve(target)}`
}

/** 观测目录（持久化用）。 */
export function observationDir(): string {
  return path.join(dataDir(), 'fs-observations')
}

function sessionFile(sessionId: string): string {
  const hash = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  return path.join(observationDir(), `${hash}.json`)
}

/** 从磁盘读回某会话的观测表（只读一次，之后用内存表）。 */
function loadSession(sessionId: string): void {
  const file = sessionFile(sessionId)
  if (!fs.existsSync(file)) return
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return
  }
  if (!Array.isArray(parsed)) return
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { target?: unknown; observation?: unknown }
    if (typeof record.target !== 'string' || typeof record.observation !== 'object' || record.observation === null) continue
    const observation = record.observation as Observation
    if (typeof observation.mtimeMs !== 'number' || typeof observation.size !== 'number') continue
    TABLE.set(keyOf(sessionId, record.target), {
      exists: observation.exists === true,
      mtimeMs: observation.mtimeMs,
      size: observation.size,
      ...(typeof observation.hash === 'string' ? { hash: observation.hash } : {}),
      at: typeof observation.at === 'number' ? observation.at : Date.now(),
    })
  }
}

function flushSession(sessionId: string): void {
  const timer = FLUSH_TIMER.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    FLUSH_TIMER.delete(sessionId)
  }
  const prefix = `${sessionId}\u0000`
  const entries: Array<{ target: string; observation: Observation }> = []
  for (const [key, observation] of TABLE) {
    if (!key.startsWith(prefix)) continue
    entries.push({ target: key.slice(prefix.length), observation })
  }
  if (entries.length === 0) return
  // 只保留最近的 MAX_PERSISTED 条。
  entries.sort((a, b) => b.observation.at - a.observation.at)
  const kept = entries.slice(0, MAX_PERSISTED)
  try {
    fs.mkdirSync(observationDir(), { recursive: true })
    fs.writeFileSync(sessionFile(sessionId), JSON.stringify(kept), 'utf8')
    DIRTY.delete(sessionId)
  } catch {
    /* 磁盘满 / 权限：内存表仍然有效 */
  }
}

function scheduleFlush(sessionId: string): void {
  if (sessionId === 'global') return
  if (FLUSH_TIMER.has(sessionId)) return
  const timer = setTimeout(() => flushSession(sessionId), FLUSH_DEBOUNCE_MS)
  timer.unref?.()
  FLUSH_TIMER.set(sessionId, timer)
}

/** 记录一次成功观测（`read_file` / `stat` / `list_dir` 调用）。 */
export function recordObservation(target: string, observation?: Observation): void {
  if (!observationEnabled()) return
  const sessionId = currentObservationSession()
  loadSession(sessionId)
  const resolved = path.resolve(target)
  const existing = observation ?? readStat(resolved)
  TABLE.set(keyOf(sessionId, resolved), { ...existing, at: Date.now() })
  DIRTY.add(sessionId)
  scheduleFlush(sessionId)
}

/** 读一次文件签名；不存在返回 exists:false 的记录。 */
export function readStat(target: string): Observation {
  try {
    const stat = fs.statSync(target)
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, at: Date.now() }
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, at: Date.now() }
  }
}

/** 记录「目标不存在」的观测（写新文件前常见）。 */
export function recordMissing(target: string): void {
  recordObservation(target, { exists: false, mtimeMs: 0, size: 0, at: Date.now() })
}

/** 丢掉某目标的观测（删除文件后）。 */
export function forgetObservation(target: string): void {
  const sessionId = currentObservationSession()
  TABLE.delete(keyOf(sessionId, target))
}

/** 当前会话的观测条数（验证脚本用）。 */
export function observationCount(sessionId?: string): number {
  const session = sessionId ?? currentObservationSession()
  const prefix = `${session}\u0000`
  let count = 0
  for (const key of TABLE.keys()) {
    if (key.startsWith(prefix)) count += 1
  }
  return count
}

/** 清空观测表（测试用）。 */
export function resetObservations(): void {
  TABLE.clear()
  DIRTY.clear()
  for (const timer of FLUSH_TIMER.values()) clearTimeout(timer)
  FLUSH_TIMER.clear()
}

/** 立即落盘（进程退出前 / 测试用）。 */
export function flushObservations(): void {
  for (const sessionId of [...DIRTY]) flushSession(sessionId)
}

/**
 * 写入前的强校验。
 *
 * `allowCreate`：目标不存在时允许（新建 / 覆盖写入）。传 false 时，
 * 「观测过但文件已被删」也算 `FS_STALE`。
 * `expectedHash`：调用方显式给的更强签名，存在时优先于 mtime/size 比对。
 */
export function assertFresh(
  target: string,
  options: { allowCreate?: boolean; expectedHash?: string; expectedMtime?: number } = {},
): void {
  if (!observationEnabled()) return
  const resolved = path.resolve(target)
  // 显式 hash 比观测表更强：直接走原来的冲突检测。
  if (typeof options.expectedHash === 'string' && options.expectedHash.length > 0) return
  if (typeof options.expectedMtime === 'number' && Number.isFinite(options.expectedMtime)) return

  const sessionId = currentObservationSession()
  loadSession(sessionId)
  const key = keyOf(sessionId, resolved)
  const recorded = TABLE.get(key)
  const now = readStat(resolved)

  if (recorded === undefined) {
    if (!now.exists) {
      // 新建：记一笔，后续同一次会话里再写不会再被拦。
      TABLE.set(key, now)
      return
    }
    throw new ToolError(
      'FS_NOT_OBSERVED',
      `拒绝写入未观测的文件：${resolved}。先用 read_file 读它（或用 apply_patch 的 Add File 新建），再写。`,
      { path: resolved, code: 'FS_NOT_OBSERVED' },
    )
  }

  if (!now.exists) {
    if (recorded.exists && options.allowCreate !== true) {
      throw new ToolError(
        'FS_STALE',
        `文件在观测后已被删除：${resolved}。重新确认后再写（read_file 或 stat）。`,
        { path: resolved, recorded, now },
      )
    }
    TABLE.set(key, now)
    return
  }

  if (!recorded.exists) {
    // 观测时不存在，现在有了：别人创建了它，必须重新读。
    throw new ToolError(
      'FS_STALE',
      `文件在观测后被其他进程创建：${resolved}。先 read_file 再写。`,
      { path: resolved, recorded, now },
    )
  }

  if (recorded.mtimeMs !== now.mtimeMs || recorded.size !== now.size) {
    throw new ToolError(
      'FS_STALE',
      `文件已被修改（观测时 ${recorded.size} 字节 / mtime ${recorded.mtimeMs}，现在 ${now.size} 字节 / mtime ${now.mtimeMs}）：${resolved}。重新读取后再写。`,
      { path: resolved, recorded, now },
    )
  }
}

/** 写入成功后刷新观测（`write_file` / `edit_file` / `apply_patch` 调用）。 */
export function recordAfterWrite(target: string): void {
  recordObservation(target)
}
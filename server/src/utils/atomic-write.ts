/**
 * 原子写：先写临时文件再 rename，避免半截 JSON 被下次启动读坏。
 *
 * Windows 上 `EPERM / EBUSY / EACCES` 很常见，成因通常是：
 *   - 临时文件名固定（`<file>.<pid>.tmp`），上一次 rename 失败后残留，
 *     下一次 open 撞上仍被占用的旧文件；
 *   - Defender / 杀软实时扫描刚创建的文件，短暂以独占方式持有；
 *   - 目标文件正被另一个进程（或本进程的另一次写）打开。
 *
 * 因此这里：
 *   1. 临时文件名带随机后缀，绝不与残留 / 被锁的 `.tmp` 冲突；
 *   2. 写入与 rename 遇可重试错误时按指数退避重试；
 *   3. 重试仍失败则回退为直接写目标（宁可非原子，也不要丢数据），
 *      直接写同样带重试；
 *   4. `safeAtomicWriteFileSync` 永不抛出，只记录日志 —— 持久化失败
 *      不应让正在进行的模型回合直接失败。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 值得重试的错误码（瞬时锁 / 扫描 / 资源紧张）。 */
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOSPC', 'EMFILE', 'ENFILE'])

function isRetryable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code !== undefined && RETRYABLE.has(code)
}

/** 同步休眠（Node 主线程可用）。 */
function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

let seq = 0

/**
 * 原子写文件。成功返回；可重试错误会退避重试；最终失败回退直接写。
 * 直接写也失败时抛出原始错误。
 */
export function atomicWriteFileSync(target: string, data: string | Uint8Array): void {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const base = path.basename(target)
  const attempts = 5
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tmp = path.join(
      dir,
      `.${base}.${process.pid}.${Date.now().toString(36)}.${(seq++).toString(36)}.tmp`,
    )
    try {
      fs.writeFileSync(tmp, data, 'utf8')
      fs.renameSync(tmp, target)
      return
    } catch (error) {
      lastError = error
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* 清理失败可忽略：下次启动的清理会兜底 */
      }
      if (!isRetryable(error) || attempt === attempts - 1) break
      sleepSync(25 * (attempt + 1))
    }
  }
  // 回退：直接写目标。目标被锁时同样会失败，但至少覆盖了「tmp 残留」这类成因。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(target, data, 'utf8')
      return
    } catch (error) {
      lastError = error
      if (!isRetryable(error) || attempt === 2) break
      sleepSync(30 * (attempt + 1))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * 永不抛出的原子写：失败只记日志。用于持久化路径，避免一次瞬时锁
 * 把正在进行的模型回合打成 `MODEL_FAILED`。
 */
export function safeAtomicWriteFileSync(target: string, data: string | Uint8Array, label?: string): boolean {
  try {
    atomicWriteFileSync(target, data)
    return true
  } catch (error) {
    const where = label ?? target
    console.error(`[wexora-server] 持久化失败（${where}）：`, error)
    return false
  }
}

/**
 * 清理数据目录里残留的 `.*.tmp` 文件（上次异常退出 / rename 失败留下）。
 * 启动时调用一次即可。
 */
export function cleanupStaleTmp(dir: string): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!name.endsWith('.tmp')) continue
    const full = path.join(dir, name)
    try {
      fs.unlinkSync(full)
    } catch {
      /* 被占用则跳过 */
    }
  }
}
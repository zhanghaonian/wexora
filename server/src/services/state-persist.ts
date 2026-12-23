/**
 * 内存态 → 磁盘的定时同步（P4-4）。
 *
 * goals / plans / todos / tasks 四个域原来都是模块级 `Map`，进程重启即丢：
 * 计划审批到一半重启，计划就没了。
 *
 * 为什么用「定时快照 + 脏检查」而不是在每个 mutator 里加 persist：
 *   - 这四个域的写路径分散在十几个方法里，逐个加容易漏；
 *   - 快照比对只做一次 JSON 序列化，状态没变就不写盘；
 *   - 进程退出前再强制刷一次（`flush()`）。
 *
 * 代价是最多丢 5 秒的状态（崩溃时）。对「计划 / 任务清单」这类数据可以接受；
 * 会话记录那种不能丢的走的是 sessions.ts 自己的分片持久化。
 */
import fs from 'node:fs'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface StateSync {
  /** 立即写一次（进程退出前调用）。 */
  flush(): void
  /** 停止定时器。 */
  stop(): void
}

/**
 * 启动定时同步。
 *
 * @param file      目标 JSON 文件
 * @param collect   收集当前状态的函数（返回可 JSON 序列化的对象）
 * @param intervalMs 同步间隔，默认 5000
 */
export function startStateSync(file: string, collect: () => unknown, intervalMs = 5_000): StateSync {
  let last = ''
  let stopped = false

  const write = (): void => {
    let next: string
    try {
      next = JSON.stringify(collect())
    } catch {
      return
    }
    if (next === last) return
    // 首次写入也要落盘（last 为空串）。
    safeAtomicWriteFileSync(file, next, file)
    last = next
  }

  // 启动时先读一次，避免把磁盘上的旧状态覆盖成空。
  try {
    last = fs.readFileSync(file, 'utf8')
  } catch {
    last = ''
  }

  const timer = setInterval(write, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    flush: write,
    stop: () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      write()
    },
  }
}
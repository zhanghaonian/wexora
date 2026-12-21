/**
 * 崩溃 / 未捕获异常记录（P9-07）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface CrashRecord {
  id: string
  message: string
  stack?: string
  context?: Record<string, unknown>
  at: number
}

const FILE = path.join(ensureDataDir(), 'crashes.jsonl')

function load(): CrashRecord[] {
  try {
    return fs
      .readFileSync(FILE, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as CrashRecord)
  } catch {
    return []
  }
}

let crashes: CrashRecord[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, `${crashes.map((item) => JSON.stringify(item)).join('\n')}\n`, 'crashes')
}

export function recordCrash(input: { message: string; stack?: string; context?: Record<string, unknown> }): CrashRecord {
  const record: CrashRecord = {
    id: `crash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    message: String(input.message ?? ''),
    ...(input.stack === undefined ? {} : { stack: input.stack }),
    ...(input.context === undefined ? {} : { context: input.context }),
    at: Date.now(),
  }
  crashes.push(record)
  if (crashes.length > 500) crashes = crashes.slice(-500)
  persist()
  return record
}

export function listCrashes(limit = 100): { crashes: CrashRecord[] } {
  return { crashes: crashes.slice(-Math.max(1, limit)).reverse() }
}

export function exportCrashes(): string {
  return crashes.map((item) => JSON.stringify(item)).join('\n')
}

/** 注册进程级兜底；返回卸载函数。 */
export function installCrashHandlers(): () => void {
  const onUncaught = (error: Error): void => {
    recordCrash({ message: error.message, stack: error.stack, context: { kind: 'uncaughtException' } })
    console.error('[wexora-server] uncaughtException：', error)
  }
  const onRejection = (reason: unknown): void => {
    const error = reason instanceof Error ? reason : new Error(String(reason))
    recordCrash({ message: error.message, stack: error.stack, context: { kind: 'unhandledRejection' } })
    console.error('[wexora-server] unhandledRejection：', error)
  }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onRejection)
  return () => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onRejection)
  }
}

/**
 * 交互式 PTY 会话（P2-3）。
 *
 * `run_command` 是「发起 → 等结束」，处理不了需要交互的命令：登录提示、
 * 确认问答、REPL、TUI。这里给 agent 一个持久 shell：
 *
 *   start → send / read / expect → kill
 *
 * 与用户终端面板（`services/terminal.ts`）共用 `node-pty`，但状态独立：
 * agent 的会话按 id 存在内存里，进程退出即清理。
 *
 * 安全边界：
 *   - 只允许在工具工作区内启动（cwd 由调用方校验）；
 *   - 环境变量走 `toolEnv` 白名单；
 *   - 输出环形缓冲有上限，避免长会话吃内存；
 *   - 会话有空闲超时，超期自动回收。
 */
import os from 'node:os'
import path from 'node:path'
import * as pty from 'node-pty'
import { buildToolEnv } from './toolEnv.js'

export interface PtySession {
  id: string
  shell: string
  cwd: string
  createdAt: number
  lastActiveAt: number
  exitCode: number | undefined
  /** 环形缓冲：最近 MAX_BUFFER 字符。 */
  buffer: string
  /** 已读偏移（相对 buffer 末尾）。 */
  readOffset: number
}

const MAX_BUFFER = 200_000
/** 空闲回收：30 分钟没动静就杀掉。 */
const IDLE_TIMEOUT_MS = 30 * 60_000

const sessions = new Map<string, PtySession>()
const procs = new Map<string, pty.IPty>()

let seq = 0

function nextId(): string {
  seq += 1
  return `pty-${Date.now().toString(36)}-${seq}`
}

function defaultShell(): string {
  if (process.platform === 'win32') {
    // 优先 PowerShell：cmd 的多行 / 引号行为太容易踩坑。
    return process.env.ComSpec ?? 'cmd.exe'
  }
  return process.env.SHELL ?? '/bin/sh'
}

export interface PtyStartOptions {
  cwd: string
  shell?: string
  /** 附加环境变量（会与白名单合并）。 */
  env?: Record<string, string>
  cols?: number
  rows?: number
}

/** 启动一个交互式会话。 */
export function startPty(options: PtyStartOptions): PtySession {
  const shell = options.shell ?? defaultShell()
  const env = { ...buildToolEnv(), ...(options.env ?? {}) }
  // Windows 上 ConEmu / ANSICON 之类的变量会让输出带转义序列，清掉。
  delete env.ANSICON
  delete env.ConEmuANSI
  const proc = pty.spawn(shell, [], {
    name: 'xterm-color',
    cols: options.cols ?? 120,
    rows: options.rows ?? 32,
    cwd: options.cwd,
    env: env as Record<string, string>,
  })
  const session: PtySession = {
    id: nextId(),
    shell,
    cwd: options.cwd,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    exitCode: undefined,
    buffer: '',
    readOffset: 0,
  }
  proc.onData((data: string) => {
    session.buffer = `${session.buffer}${data}`.slice(-MAX_BUFFER)
    session.lastActiveAt = Date.now()
  })
  proc.onExit((event) => {
    session.exitCode = event.exitCode
    session.lastActiveAt = Date.now()
  })
  sessions.set(session.id, session)
  procs.set(session.id, proc)
  return session
}

export function listPty(): PtySession[] {
  return [...sessions.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
}

export function getPty(id: string): PtySession | undefined {
  return sessions.get(id)
}

/** 写入输入。 */
export function writePty(id: string, data: string): void {
  const proc = procs.get(id)
  if (proc === undefined) throw new Error(`PTY 会话不存在或已退出：${id}`)
  proc.write(data)
  sessions.get(id)!.lastActiveAt = Date.now()
}

/**
 * 读取自上次读取以来的输出。
 *
 * 返回 `{ text, eof }`：`eof` 为 true 表示进程已退出且输出已读完。
 */
export function readPty(id: string): { text: string; eof: boolean } {
  const session = sessions.get(id)
  if (session === undefined) throw new Error(`PTY 会话不存在：${id}`)
  const text = session.buffer.slice(session.readOffset)
  session.readOffset = session.buffer.length
  session.lastActiveAt = Date.now()
  return { text, eof: session.exitCode !== undefined && text.length === 0 }
}

/** 等待输出里出现匹配项，或超时。 */
export async function expectPty(
  id: string,
  pattern: RegExp,
  timeoutMs: number,
): Promise<{ matched: boolean; text: string }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const session = sessions.get(id)
    if (session === undefined) return { matched: false, text: '' }
    const text = session.buffer.slice(session.readOffset)
    if (pattern.test(text)) return { matched: true, text }
    if (session.exitCode !== undefined) return { matched: false, text }
    if (Date.now() >= deadline) return { matched: false, text }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** 终止会话。 */
export function killPty(id: string): boolean {
  const proc = procs.get(id)
  const session = sessions.get(id)
  if (proc === undefined || session === undefined) return false
  try {
    proc.kill()
  } catch {
    /* 已经退出 */
  }
  procs.delete(id)
  sessions.delete(id)
  return true
}

/** 回收空闲超时的会话（由调用方周期性调用）。 */
export function reapIdlePtys(now = Date.now()): number {
  let reaped = 0
  for (const [id, session] of sessions) {
    if (now - session.lastActiveAt < IDLE_TIMEOUT_MS) continue
    try {
      procs.get(id)?.kill()
    } catch {
      /* ignore */
    }
    procs.delete(id)
    sessions.delete(id)
    reaped += 1
  }
  return reaped
}

/** 全部终止（进程退出前调用）。 */
export function killAllPtys(): void {
  for (const id of [...procs.keys()]) killPty(id)
}

/** 默认 shell（给工具描述用）。 */
export function ptyDefaultShell(): string {
  return defaultShell()
}

/** 工作区内的临时目录（给需要落盘的交互脚本用）。 */
export function ptyTempDir(): string {
  return path.join(os.tmpdir(), 'wexora-pty')
}
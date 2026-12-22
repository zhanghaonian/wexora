/**
 * 持久 shell 会话（终端用）——基于 `node-pty` 的真控制台。
 *
 * 为什么用 pty 而不是 `spawn` + 管道：Windows 上 `cmd.exe` 在管道 stdio 下
 * **不会回显命令输出**（它需要真控制台 / conpty 才能交互式回显）。pty 给的是
 * 一个真正的伪终端，回显、ANSI 颜色、光标定位、`cd` 后的提示符都正常。
 *
 * `node-pty` 是 `@deepseek-ai/dsh-subprocess-local` 的传递依赖，已在
 * `package-lock.json` 里，不新增依赖。
 */
import { createRequire } from 'node:module'
import type { IPty } from 'node-pty'

export type ShellKind = 'cmd' | 'powershell' | 'pwsh' | 'bash'

export interface ShellSessionOptions {
  /** 工作目录（会话工作区）。 */
  cwd: string
  /** shell 种类；缺省按平台选（Windows → cmd，其余 → bash）。 */
  shell?: ShellKind
  /** 附加环境变量。 */
  env?: Record<string, string>
  /** 列数 / 行数。 */
  cols?: number
  rows?: number
}

export interface ShellSession {
  readonly id: string
  readonly shell: ShellKind
  readonly cwd: string
  /** 写输入（原样交给 pty，回车由调用方带 `\r`）。 */
  write(data: string): void
  /** 改变终端尺寸（pty 会发 SIGWINCH / 重排）。 */
  resize(cols: number, rows: number): void
  /** 中断当前前台进程（发 Ctrl+C 字节）。 */
  interrupt(): void
  /** 结束会话。 */
  close(): void
  readonly closed: boolean
  /** 输出回调（pty 把 stdout/stderr 合并成一条流）。 */
  onData(listener: (text: string) => void): () => void
  /** 退出回调。 */
  onExit(listener: (code: number | null, signal: string | null) => void): () => void
}

/** 平台默认 shell。 */
export function defaultShellKind(): ShellKind {
  return process.platform === 'win32' ? 'cmd' : 'bash'
}

/** shell 种类 → 可执行文件与参数。 */
function commandFor(kind: ShellKind): { command: string; args: string[] } {
  switch (kind) {
    case 'powershell':
      return { command: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] }
    case 'pwsh':
      return { command: 'pwsh.exe', args: ['-NoLogo', '-NoProfile'] }
    case 'bash':
      return { command: process.platform === 'win32' ? 'bash.exe' : '/bin/bash', args: [] }
    default:
      return { command: 'cmd.exe', args: [] }
  }
}

/**
 * 延迟加载 `node-pty`：它是原生模块（含 `.node` 二进制），打包后可能解析不到，
 * 失败时给出明确错误。用 `createRequire` 是因为本服务以 ESM 构建，全局 `require`
 * 不存在。
 */
function loadPty(): typeof import('node-pty') {
  return createRequire(import.meta.url)('node-pty') as typeof import('node-pty')
}

export function openShellSession(options: ShellSessionOptions): ShellSession {
  const kind = options.shell ?? defaultShellKind()
  const { command, args } = commandFor(kind)
  const cwd = options.cwd.length > 0 ? options.cwd : process.cwd()
  const id = `sh-${Math.random().toString(36).slice(2, 10)}`

  const pty: IPty = loadPty().spawn(command, args, {
    name: 'xterm-256color',
    cols: options.cols ?? 120,
    rows: options.rows ?? 32,
    cwd,
    env: { ...process.env, TERM: 'xterm-256color', ...(options.env ?? {}) } as Record<string, string>,
  })

  let closed = false
  const dataListeners = new Set<(text: string) => void>()
  const exitListeners = new Set<(code: number | null, signal: string | null) => void>()

  const dataDisposable = pty.onData((text: string) => {
    for (const listener of [...dataListeners]) listener(text)
  })
  const exitDisposable = pty.onExit((event: { exitCode: number; signal?: number }) => {
    closed = true
    for (const listener of [...exitListeners]) listener(event.exitCode, null)
    dataListeners.clear()
    exitListeners.clear()
    dataDisposable.dispose()
    exitDisposable.dispose()
  })

  return {
    id,
    shell: kind,
    cwd,
    write(data: string): void {
      if (closed) return
      try {
        pty.write(data)
      } catch {
        /* 进程已走 */
      }
    },
    resize(cols: number, rows: number): void {
      if (closed) return
      try {
        pty.resize(Math.max(20, cols), Math.max(5, rows))
      } catch {
        /* ignore */
      }
    },
    interrupt(): void {
      if (closed) return
      // pty 下 Ctrl+C 就是发 0x03 字节，shell 自己处理。
      try {
        pty.write('\u0003')
      } catch {
        /* ignore */
      }
    },
    close(): void {
      if (closed) return
      closed = true
      try {
        pty.kill()
      } catch {
        /* ignore */
      }
      dataListeners.clear()
      exitListeners.clear()
    },
    get closed(): boolean {
      return closed
    },
    onData(listener): () => void {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener): () => void {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },
  }
}

/** 会话表（进程内；终端连接断开时由调用方 close）。 */
const sessions = new Map<string, ShellSession>()

export function createShellSession(options: ShellSessionOptions): ShellSession {
  const session = openShellSession(options)
  sessions.set(session.id, session)
  return session
}

export function getShellSession(id: string): ShellSession | undefined {
  return sessions.get(id)
}

export function closeShellSession(id: string): boolean {
  const session = sessions.get(id)
  if (session === undefined) return false
  session.close()
  sessions.delete(id)
  return true
}

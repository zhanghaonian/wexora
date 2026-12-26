/**
 * 代码执行沙箱 / Notebook（P7-16）。
 *
 * 在 `<dataDir>/notebook/` 下写临时文件，spawn python / node 执行，
 * 带超时与输出上限。不是容器级隔离，但比直接 `run_command` 更收敛。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { buildToolEnv } from './toolEnv.js'
import { requireSandboxHelper, sandboxWriteArgs, toolSandboxEnabled } from '../sandbox/helper.js'
import { sandboxHelperArgs } from '../utils/shell.js'
import { getSessionAccessMode } from './toolPermissions.js'

export interface NotebookResult {
  language: 'python' | 'node'
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
  file: string
}

const MAX_OUTPUT = 200_000

let cachedNodeBin: string | undefined

/**
 * 取一个真正能执行 JS 的 node 可执行文件。
 *
 * `process.execPath` 在桌面端是 **Electron 主程序**（`Agent Desktop.exe`），
 * 不是 node：给它传脚本路径会以「启动应用」的方式运行，轻则什么都不做、
 * 重则在沙箱化进程里直接 FATAL（`install_dir_access.cc`：Sandboxed
 * processes cannot read <安装目录>）。此前 notebook 的 node 单元格用的就是
 * `process.execPath`，在桌面端 100% 失败，而服务端（纯 node）看起来正常。
 *
 * 解析顺序：
 *   1. `WEXORA_NODE_BIN` 显式指定；
 *   2. `process.execPath` 的文件名确实是 `node.exe` / `nodejs` 时直接用它；
 *   3. 在 PATH 里找（Windows 用 `where.exe`，其余用 `which`）；
 *   4. 都找不到才退回 `process.execPath`（至少与从前行为一致）。
 */
function resolveNodeBin(): string {
  if (cachedNodeBin !== undefined) return cachedNodeBin
  const explicit = process.env.WEXORA_NODE_BIN?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    cachedNodeBin = explicit
    return cachedNodeBin
  }
  const looksLikeNode = /(^|[/\\])node(\.exe)?$/i.test(process.execPath)
  if (looksLikeNode) {
    cachedNodeBin = process.execPath
    return cachedNodeBin
  }
  try {
    const isWin = process.platform === 'win32'
    const out = execFileSync(isWin ? 'where.exe' : 'which', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })
    const found = out
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.length > 0 && (isWin ? /node\.exe$/i.test(item) : true))
    if (found !== undefined) {
      cachedNodeBin = found
      return cachedNodeBin
    }
  } catch {
    /* 找不到就用 fallback */
  }
  cachedNodeBin = process.execPath
  return cachedNodeBin
}

/** 测试用：清掉 node 可执行文件的缓存。 */
export function resetNodeBin(): void {
  cachedNodeBin = undefined
}

export function runNotebook(input: {
  language: 'python' | 'node'
  code: string
  timeoutMs?: number
  /** 可选：工作目录（工具层解析到工作区内）；默认用临时目录。 */
  cwd?: string
  /** 可选：会话 id，用于按访问模式决定写入限制。 */
  sessionId?: string
  /** 可选：工作区根，用于 G-1 的写入限制授权。缺省用 cwd。 */
  workspaceRoot?: string
}): Promise<NotebookResult> {
  const language = input.language === 'node' ? 'node' : 'python'
  const code = String(input.code ?? '')
  if (code.trim().length === 0) return Promise.reject(new Error('code is required'))
  const timeoutMs = Math.max(1_000, Math.min(120_000, input.timeoutMs ?? 30_000))
  const dir = path.join(ensureDataDir(), 'notebook')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${language}-${randomUUID()}.${language === 'node' ? 'js' : 'py'}`)
  fs.writeFileSync(file, code, 'utf8')
  const command = language === 'node' ? resolveNodeBin() : 'python'
  const args = language === 'node' ? [file] : [file]
  const started = Date.now()
  return new Promise<NotebookResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const helper = toolSandboxEnabled() ? requireSandboxHelper('notebook') : undefined
    // G-1：notebook 与 run_command / job_start 用同一套写入限制。
    const sessionId = input.sessionId ?? ''
    const accessMode = getSessionAccessMode(sessionId)
    const sandboxWrite =
      accessMode === 'danger-full-access'
        ? []
        : sandboxWriteArgs({
            mode: accessMode,
            workspaceRoot: input.workspaceRoot ?? input.cwd ?? dir,
            sessionId,
          })
    const childEnv = buildToolEnv()
    const proc =
      helper === undefined
        ? spawn(command, args, {
            cwd: input.cwd ?? dir,
            windowsHide: true,
            // P0-8：之前不传 env，等于把主进程的全部环境变量（含 API Key）交给
            // 每次 notebook 执行。与 run_command / jobs 用同一份白名单。
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(
            helper,
            sandboxHelperArgs([command, ...args], {
              cwd: input.cwd ?? dir,
              writeArgs: sandboxWrite,
            }),
            {
              cwd: input.cwd ?? dir,
              windowsHide: true,
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          )
    const timer = setTimeout(() => {
      timedOut = true
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        language,
        exitCode,
        stdout: stdout.slice(0, MAX_OUTPUT),
        stderr: stderr.slice(0, MAX_OUTPUT),
        timedOut,
        durationMs: Date.now() - started,
        file,
      })
    }
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > MAX_OUTPUT) proc.kill()
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > MAX_OUTPUT) proc.kill()
    })
    proc.on('error', (error) => {
      stderr += String(error)
      finish(null)
    })
    proc.on('close', (code) => finish(code))
  })
}

/**
 * 代码执行沙箱 / Notebook（P7-16）。
 *
 * 在 `<dataDir>/notebook/` 下写临时文件，spawn python / node 执行，
 * 带超时与输出上限。不是容器级隔离，但比直接 `run_command` 更收敛。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { buildToolEnv } from './toolEnv.js'
import { findSandboxHelper, toolSandboxEnabled } from '../sandbox/helper.js'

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

export function runNotebook(input: {
  language: 'python' | 'node'
  code: string
  timeoutMs?: number
  /** 可选：工作目录（工具层解析到工作区内）；默认用临时目录。 */
  cwd?: string
}): Promise<NotebookResult> {
  const language = input.language === 'node' ? 'node' : 'python'
  const code = String(input.code ?? '')
  if (code.trim().length === 0) return Promise.reject(new Error('code is required'))
  const timeoutMs = Math.max(1_000, Math.min(120_000, input.timeoutMs ?? 30_000))
  const dir = path.join(ensureDataDir(), 'notebook')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${language}-${randomUUID()}.${language === 'node' ? 'js' : 'py'}`)
  fs.writeFileSync(file, code, 'utf8')
  const command = language === 'node' ? process.execPath : 'python'
  const args = language === 'node' ? [file] : [file]
  const started = Date.now()
  return new Promise<NotebookResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const helper = toolSandboxEnabled() ? findSandboxHelper() : undefined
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
        : spawn(helper, ['--cwd', input.cwd ?? dir, '--', command, ...args], {
            cwd: input.cwd ?? dir,
            windowsHide: true,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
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

/**
 * 工具注册中心：把内置工具 / MCP / Skill / Job / Workflow 聚合成 agent 可调用的工具面。
 *
 * 对齐框架的 `ctx.tools`：每个工具有 name / description / inputSchema，
 * agent 循环把 LLM 返回的 tool_calls 分派到这里执行。
 *
 * 内置工具（框架风格的工具名，参数语义参照 alpha）：
 *   文件：read_file / write_file / edit_file / list_dir / glob / search_text
 *   执行：run_command（超时 + 输出上限 + 进程树终止）
 *   网络：web_fetch / web_search
 *   结构：json_output（JSON 解析 + 可选 JSON Schema 校验）
 *   迁移：skill / job_start / job_list / job_output / job_kill
 *         / workflow_list / workflow_run / workflow_status
 *
 * 安全边界：
 *   - 路径一律相对工作区根（`root`）解析，越界拒绝（PATH_OUT_OF_BOUNDS）；
 *   - shell 有超时与输出上限，超时杀整棵进程树；
 *   - 网络工具默认拒绝回环 / 内网 / 云元数据地址（SSRF）；
 *   - 所有失败都以 `isError` 结果回给模型，不抛飞；
 *   - 需审批工具（见 services/toolPermissions.ts）未授权时回
 *     `TOOL_APPROVAL_REQUIRED`，不执行。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { ToolError, allowPrivateHosts, assertPublicUrl, isPrivateHost } from '../services/urlGuard.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SkillService } from '../services/skills.js'
import type { McpService } from '../services/mcp.js'
import type { JobService } from '../services/jobs.js'
import type { WorkflowService } from '../services/workflows.js'
import { dataDir } from '../store/paths.js'
import { assertToolNetworkTarget, isHostAllowed } from '../services/networkPolicy.js'
import { cacheGet, cacheKey, cacheSet, isCacheableTool } from '../services/toolCache.js'
import { decodeConsoleOutput } from '../utils/console-output.js'
import { sandboxArgvFor, sandboxHelperArgs, shellSpawnCommand } from '../utils/shell.js'
import { buildToolEnv, mergeToolEnv } from '../services/toolEnv.js'
import { requireSandboxHelper, sandboxWriteArgs, toolSandboxEnabled } from '../sandbox/helper.js'
import {
  allowTool,
  checkExecutionGate,
  classifyCommand,
  currentToolSession,
  currentToolSignal,
  effectivePermissionOf,
  getSessionAccessMode,
  getSessionSandbox,
  isToolAllowed,
  runWithToolDeadline,
  type PermissionCategory,
} from '../services/toolPermissions.js'
import {
  assertFresh,
  currentObservationSession,
  observationEnabled,
  recordAfterWrite,
  recordObservation,
  runWithObservationSession,
} from '../services/fsObservation.js'
import { isSpillPath, shouldSpillTool, spillText, spilledContent } from '../services/spill.js'
import { runPostToolHooks, runPreToolHooks } from '../services/hooks.js'
import { unifiedDiff } from '../utils/diff.js'
import { applyChangesAtomically, applyOpToText, opsFromEdits, parsePatch } from './patch.js'
import { validateToolArgs } from './schema.js'

export interface ToolResult {
  /** 结构化输出（JSON，给程序 / 前端用）。 */
  output?: unknown
  /** 给模型看的文本。 */
  content?: string
  /** 是否为错误结果（sessions 的工具循环据此构造 isError 的 tool/result）。 */
  isError?: boolean
  /** 工具级错误码（不是 rpcErrorSchema 的 code）。 */
  error?: { code: string; message: string; details?: Record<string, unknown> }
  /** 可选：把图片作为图像块回给支持视觉的模型（view_image）。 */
  image?: { data: string; mimeType: string }
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (args: Record<string, unknown>) => Promise<ToolResult>
  /** schema 版本（P3-01）；缺省 1。 */
  schemaVersion?: number
  /** 工具分组（P3-03）；缺省按名称推断。 */
  group?: string
  /**
   * G-4：单次调用的截止时间（ms）。到点后由 registry 返回 `TOOL_TIMEOUT`，
   * 并向工具传入 `currentToolSignal()`（协作式：不硬杀线程）。
   * 未声明时用内置默认表 `TOOL_TIMEOUTS`；两者都没有则不限时。
   */
  timeoutMs?: number
}

/**
 * G-4：内置工具的默认截止时间（ms）。
 *
 * 内核（`dsh` 的 `bash`/`read`/`write`/`edit`）有意不给这些工具声明超时，
 * 只让工具自己内部计时；Wexora 的做法是全部声明，形成完整覆盖（文档 §12
 * G-4 的「可超越点」）。数值取「正常最快完成时间的 2~5 倍」，避免误伤慢机器。
 */
const TOOL_TIMEOUTS: Readonly<Record<string, number>> = {
  read_file: 30_000,
  stat: 30_000,
  list_dir: 30_000,
  view_image: 60_000,
  write_file: 60_000,
  edit_file: 60_000,
  apply_patch: 120_000,
  move_file: 60_000,
  delete_file: 60_000,
  glob: 120_000,
  search_text: 120_000,
  run_command: 300_000,
  job_start: 30_000,
  job_list: 30_000,
  job_output: 60_000,
  job_kill: 30_000,
  web_fetch: 120_000,
  web_search: 60_000,
  wait_for_change: 300_000,
  json_output: 30_000,
  skill: 30_000,
  workflow_list: 30_000,
  workflow_run: 300_000,
  workflow_status: 30_000,
  office_write: 120_000,
  chart_svg: 30_000,
  image_svg: 30_000,
  image_generate: 240_000,
  design_render: 120_000,
  browser_cdp: 90_000,
  computer_use: 60_000,
  screenshot: 45_000,
  screen_record: 120_000,
}

/** 单个工具结果的内联上限（字节）。超过则 spill 到磁盘。 */
const DEFAULT_TOOL_RESULT_INLINE_BYTES = 50_000

/** 环境变量覆盖：`WEXORA_TOOL_RESULT_MAX_BYTES`（0 = 关闭 spill）。 */
function toolResultInlineLimit(): number {
  const raw = process.env.WEXORA_TOOL_RESULT_MAX_BYTES
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_TOOL_RESULT_INLINE_BYTES
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_TOOL_RESULT_INLINE_BYTES
}

/**
 * G-2：把超限的工具结果替换成「有界预览 + 落盘全文 + 取回指引」。
 *
 * 只处理 `content` 文本；`output`（结构化）保持不变，但把 `spill_path`
 * 塞进去，模型与前端都能看到全文在哪。跳过 `read_file` / `write_file` 等
 * 会形成 `read → spill → read again` 循环的工具。
 */
function maybeSpill(name: string, args: Record<string, unknown>, result: ToolResult): ToolResult {
  if (result.isError === true || result.content === undefined) return result
  if (!shouldSpillTool(name)) return result
  const limit = toolResultInlineLimit()
  if (limit <= 0) return result
  const bytes = Buffer.byteLength(result.content, 'utf8')
  if (bytes <= limit) return result
  const spill = spillText(currentToolSession(), name, result.content)
  const output =
    typeof result.output === 'object' && result.output !== null
      ? { ...(result.output as Record<string, unknown>), spill_path: spill.path, spilled_bytes: spill.bytes }
      : { spill_path: spill.path, spilled_bytes: spill.bytes }
  return {
    ...result,
    output,
    content: spilledContent(result.content, bytes, spill, name),
    ...(args === undefined ? {} : {}),
  }
}

export interface ToolRunner {
  run(name: string, args: Record<string, unknown>): Promise<ToolResult>
}

export interface ToolRegistryOptions {
  /** 工作区根：所有相对路径都相对于它解析，越界拒绝。 */
  root?: string
}

/**
 * 会话工作区根（AsyncLocalStorage）。
 *
 * 工具注册中心是全局单例，但每个会话的工作区不同。`index.ts` 在调用
 * `registry.run` 前用 `runWithToolRoot(session.cwd, …)` 把本会话的工作区
 * 放进 ALS，文件类工具（read/write/edit/list/glob/search/run_command）据此
 * 解析相对路径；未设置时回落到默认工作区（`<dataDir>/workspace`）。
 */
const TOOL_ROOT = new AsyncLocalStorage<string>()

/**
 * P1-8：子智能体的写范围（绝对路径列表）。非空时，写类工具只能落在这些
 * 目录内；越界抛 `WRITE_OUT_OF_SCOPE`。shell 工具不在覆盖范围内（见文档）。
 */
const TOOL_WRITE_SCOPE = new AsyncLocalStorage<string[] | undefined>()

/** 在写范围内执行 fn；scope 为空表示不限制。 */
export function runWithWriteScope<T>(scope: string[] | undefined, fn: () => T): T {
  return scope === undefined || scope.length === 0 ? fn() : TOOL_WRITE_SCOPE.run(scope, fn)
}

/** 校验写目标是否落在允许范围内。 */
function assertWriteAllowed(target: string): void {
  const scope = TOOL_WRITE_SCOPE.getStore()
  if (scope === undefined || scope.length === 0) return
  const resolved = path.resolve(target)
  const allowed = scope.some((root) => {
    const base = path.resolve(root)
    return resolved === base || resolved.startsWith(`${base}${path.sep}`)
  })
  if (!allowed) {
    throw new ToolError('WRITE_OUT_OF_SCOPE', `写入路径超出允许范围：${target}`, { path: target, scope })
  }
}

/**
 * 在指定工作区根的上下文里执行 fn。
 * `root` 为空（无会话，例如工作流直接调用）时不设置，沿用注册表默认根。
 */
export function runWithToolRoot<T>(root: string | undefined, fn: () => T): T {
  return root !== undefined && root.length > 0 ? TOOL_ROOT.run(root, fn) : fn()
}

const OBJECT_SCHEMA = { type: 'object', properties: {} }

// ---------------------------------------------------------------- 常量与错误

/** 读文件默认 / 最大字节。 */
const DEFAULT_READ_BYTES = 200_000
const MAX_READ_BYTES = 1_000_000
/** 写文件上限。 */
const MAX_WRITE_BYTES = 2_000_000
/** shell 默认超时 / 最大超时。 */
const DEFAULT_SHELL_TIMEOUT_MS = 60_000
const MAX_SHELL_TIMEOUT_MS = 300_000
/** shell 单路输出上限。 */
const DEFAULT_SHELL_OUTPUT_BYTES = 60_000
const MAX_SHELL_OUTPUT_BYTES = 200_000
/** 列表 / 搜索结果上限。 */
const MAX_LIST_ENTRIES = 1_000
const MAX_GLOB_MATCHES = 500
const DEFAULT_SEARCH_RESULTS = 100
const MAX_SEARCH_RESULTS = 500
const MAX_FILE_BYTES = 2_000_000
/** 网页抓取默认 / 最大字符。 */
const DEFAULT_WEB_CHARS = 20_000
const MAX_WEB_CHARS = 200_000
const DEFAULT_WEB_TIMEOUT_MS = 20_000
const MAX_WEB_TIMEOUT_MS = 120_000
/** web_fetch 手动跟随的最大重定向跳数（每跳都重新做 SSRF 校验）。 */
const MAX_WEB_REDIRECTS = 5

/** 遍历时的剪枝目录（与 alpha 的 DEFAULT_IGNORE_DIRS 对齐）。 */
const IGNORE_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  'dist',
  'build',
  'target',
  '.idea',
  '.vscode',
  'data',
  '_internal',
  'vendor',
])

function failure(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  return {
    content: message,
    output: { error: code, message, ...(details === undefined ? {} : { details }) },
    isError: true,
    error: { code, message, ...(details === undefined ? {} : { details }) },
  }
}

/**
 * 基于工具 inputSchema 的轻量入参校验：required / type / enum。
 * 只做「能明确判错」的检查，不实现完整 JSON Schema（工具的 schema 多为
 * 简单 object + properties），避免误伤合法但复杂的参数。
 */
function validateArgs(schema: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  return validateToolArgs(schema, args)
}

function success(output: unknown, content?: string): ToolResult {
  return { output, ...(content === undefined ? {} : { content }) }
}

function str(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

// ---------------------------------------------------------------- 路径

/** 把入参路径解析到工作区根内；越界抛 ToolError。 */
function resolveWithin(root: string, input: string): string {
  const trimmed = input.trim()
  if (trimmed.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'path 不能为空')
  const resolved = path.resolve(root, trimmed)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new ToolError('PATH_OUT_OF_BOUNDS', `路径越界，已拒绝：${trimmed}`, { path: trimmed, root })
  }
  assertNoSymlinkEscape(root, resolved, trimmed)
  return resolved
}

/** 文件内容 SHA-256（冲突检测用）。 */
function hashFile(target: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
}

/** 文件签名（mtime + size），用于 `wait_for_change` 的变化检测。 */
function statSignature(target: string): string | undefined {
  try {
    const stat = fs.statSync(target)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return undefined
  }
}

/** TCP 端口探测（`wait_for_change` 用）。 */
function portProbe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok: boolean): void => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(1_000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/**
 * 乐观并发控制（P3-07）：调用方可以传 `expected_hash` / `expected_mtime`，
 * 文件在读取后被别人改过时拒绝写入，避免多智能体/多会话互相覆盖。
 */
function assertNoConflict(target: string, args: Record<string, unknown>): void {
  const expectedHash = str(args.expected_hash)
  const expectedMtime = num(args.expected_mtime, Number.NaN)
  if (expectedHash.length === 0 && !Number.isFinite(expectedMtime)) return
  const exists = fs.existsSync(target)
  if (!exists) {
    if (expectedHash.length > 0 && expectedHash !== hashFileText('')) {
      throw new ToolError('FILE_CONFLICT', '文件已被删除或不存在，expected_hash 不匹配', { path: target })
    }
    return
  }
  const stat = fs.statSync(target)
  if (Number.isFinite(expectedMtime) && Math.abs(stat.mtimeMs - expectedMtime) > 1) {
    throw new ToolError('FILE_CONFLICT', '文件已被修改（mtime 不匹配），请重新读取后再写', {
      path: target,
      expected_mtime: expectedMtime,
      actual_mtime: stat.mtimeMs,
    })
  }
  if (expectedHash.length > 0) {
    const actual = hashFile(target)
    if (actual !== expectedHash) {
      throw new ToolError('FILE_CONFLICT', '文件已被修改（hash 不匹配），请重新读取后再写', {
        path: target,
        expected_hash: expectedHash,
        actual_hash: actual,
      })
    }
  }
}

function hashFileText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/**
 * 词法在根内还不够：根里的一个符号链接可以指向根外，read/write 会跟着走。
 * 沿目标向上找最近的已存在祖先，比较它的 realpath 是否仍在根内。
 */
function assertNoSymlinkEscape(root: string, target: string, display: string): void {
  let realRoot: string
  try {
    realRoot = fs.realpathSync(root)
  } catch {
    return
  }
  let probe = target
  for (;;) {
    try {
      const real = fs.realpathSync(probe)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new ToolError('PATH_OUT_OF_BOUNDS', `路径越界（符号链接逃逸），已拒绝：${display}`, {
          path: display,
          real,
        })
      }
      return
    } catch (error) {
      if (error instanceof ToolError) throw error
      const parent = path.dirname(probe)
      if (parent === probe) return
      probe = parent
    }
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- 遍历 / 通配

interface WalkOptions {
  glob?: string
  maxEntries: number
  skipIgnoreDirs: boolean
}

/** 递归遍历工作区文件（带剪枝与上限），返回相对 posix 路径。 */
function walkFiles(root: string, start: string, options: WalkOptions): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let truncated = false
  const matcher = options.glob === undefined ? undefined : globToRegExp(options.glob)

  const visit = (dir: string): void => {
    if (truncated) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (options.skipIgnoreDirs && IGNORE_DIRS.has(entry.name)) continue
        visit(full)
        continue
      }
      if (!entry.isFile()) continue
      const rel = path.relative(start, full).split(path.sep).join('/')
      if (matcher !== undefined && !matcher.test(rel) && !matcher.test(entry.name)) continue
      files.push(rel)
      if (files.length >= options.maxEntries) {
        truncated = true
        return
      }
    }
  }

  if (isDir(start)) visit(start)
  return { files, truncated }
}

/** 简易 glob → RegExp：支持 ** 、*、?。 */
function globToRegExp(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*'
        i += 1
        if (pattern[i + 1] === '/') i += 1
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`, 'i')
}

// ---------------------------------------------------------------- shell

interface ShellOutcome {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  truncated: boolean
}

/** 执行一条 shell 命令：超时杀进程树，单路输出有上限。 */
function runShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  maxOutputBytes: number,
  env: Record<string, string>,
  signal?: AbortSignal,
  shell: 'cmd' | 'bash' | 'powershell' = 'cmd',
  sandboxWrite: string[] = [],
  sandboxEnabledOverride?: boolean,
): Promise<ShellOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ stdout: '', stderr: '工具已取消', exitCode: -1, timedOut: false, truncated: false })
      return
    }
    // Windows 的 cmd 会把多行命令截断成第一行，而且退出码仍是 0、stdout
    // 为空 —— 模型会误以为命令执行成功（实测：`python -c "…\n…"` 只跑
    // 第一行，静默返回空）。cmd 下显式拒绝；需要多行 / Unix 工具时走
    // bash 或 powershell：把命令写进临时脚本文件再执行，换行和引号都安全。
    let spawnCommand = command
    let tempFile: string | undefined
    if (process.platform === 'win32' && shell === 'bash') {
      tempFile = path.join(os.tmpdir(), `wexora-shell-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`)
      fs.writeFileSync(tempFile, command, 'utf8')
      spawnCommand = shellSpawnCommand(shell, command, tempFile)
    } else if (process.platform === 'win32' && shell === 'powershell') {
      tempFile = path.join(os.tmpdir(), `wexora-shell-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`)
      fs.writeFileSync(tempFile, command.replace(/\r?\n/g, '\r\n'), 'utf8')
      spawnCommand = shellSpawnCommand(shell, command, tempFile)
    } else if (process.platform === 'win32' && /[\r\n]/.test(command)) {
      resolve({
        stdout: '',
        stderr:
          'Windows 的 cmd 不支持多行命令（只会执行第一行，且不会报错）。' +
          '请改用 shell:"bash" 或 shell:"powershell"，或先用 write_file 把脚本写入文件再执行。',
        exitCode: 1,
        timedOut: false,
        truncated: false,
      })
      return
    }
    const cleanup = (): void => {
      if (tempFile === undefined) return
      try {
        fs.unlinkSync(tempFile)
      } catch {
        /* 临时脚本已被删 */
      }
      tempFile = undefined
    }
    // 先按字节收集，结束时一次性解码：Windows 控制台默认是 GBK（cp936），
    // 直接 toString('utf-8') 会得到大量 U+FFFD；逐 chunk 解码还会切断
    // 跨 chunk 的多字节字符。
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let outTruncated = false
    let errTruncated = false
    let timedOut = false
    let settled = false
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined

    const flush = (): { stdout: string; stderr: string } => ({
      stdout: decodeConsoleOutput(Buffer.concat(outChunks)),
      stderr: decodeConsoleOutput(Buffer.concat(errChunks)),
    })

    // P0-1：能走 OS 沙箱就走。`wexora-sandbox.exe` 用 Job Object 把整棵
    // 进程树关进作业，超时 / 停止时不会漏掉孙子进程；参数按 argv 传递，
    // 不再依赖 `shell: true` 的字符串拼接。
    const childEnv = mergeToolEnv(buildToolEnv(), env)
    const sandboxArgv = sandboxArgvFor(shell, command, tempFile)
    const helper =
      sandboxArgv === undefined || !(sandboxEnabledOverride ?? toolSandboxEnabled())
        ? undefined
        : requireSandboxHelper('run_command')
    const proc =
      helper === undefined || sandboxArgv === undefined
        ? spawn(spawnCommand, [], {
            cwd,
            shell: true,
            windowsHide: true,
            detached: process.platform !== 'win32',
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(
            helper,
            sandboxHelperArgs(sandboxArgv, { cwd, writeArgs: sandboxWrite }),
            {
              cwd,
              windowsHide: true,
              env: childEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          )

    const timer = setTimeout(() => {
      timedOut = true
      killTree(proc)
      // taskkill / kill 都可能失败（权限不足、进程已走但 close 没触发）；
      // 兜底 resolve，避免工具 Promise 永远挂起。
      fallbackTimer = setTimeout(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        resolve({ ...flush(), exitCode: -1, timedOut: true, truncated: outTruncated || errTruncated })
      }, 3_000)
    }, timeoutMs)
    timer.unref()

    const collect = (chunk: Buffer, kind: 'out' | 'err'): void => {
      const limit = maxOutputBytes
      if (kind === 'out') {
        if (outBytes >= limit) {
          outTruncated = true
          return
        }
        const take = chunk.subarray(0, Math.max(0, limit - outBytes))
        outChunks.push(take)
        outBytes += take.length
        if (take.length < chunk.length) outTruncated = true
      } else {
        if (errBytes >= limit) {
          errTruncated = true
          return
        }
        const take = chunk.subarray(0, Math.max(0, limit - errBytes))
        errChunks.push(take)
        errBytes += take.length
        if (take.length < chunk.length) errTruncated = true
      }
    }

    proc.stdout?.on('data', (chunk: Buffer) => collect(chunk, 'out'))
    proc.stderr?.on('data', (chunk: Buffer) => collect(chunk, 'err'))
    proc.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
      cleanup()
      const { stdout, stderr } = flush()
      resolve({ stdout, stderr: `${stderr}${error.message}`, exitCode: -1, timedOut, truncated: outTruncated || errTruncated })
    })
    proc.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
      cleanup()
      resolve({ ...flush(), exitCode: code ?? -1, timedOut, truncated: outTruncated || errTruncated })
    })
    // 用户点「停止」时杀整棵进程树，而不是等命令自然结束。
    const onAbort = () => {
      if (settled) return
      killTree(proc)
      if (fallbackTimer === undefined) {
        fallbackTimer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          const { stdout, stderr } = flush()
          resolve({ stdout, stderr: `${stderr}\n工具已取消`, exitCode: -1, timedOut: false, truncated: outTruncated || errTruncated })
        }, 3_000)
      }
    }
    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true })
      proc.on('close', () => signal.removeEventListener('abort', onAbort))
    }
  })
}

function killTree(proc: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32') {
    const pid = proc.pid
    if (pid !== undefined) {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    }
    return
  }
  const pid = proc.pid
  if (pid === undefined) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    proc.kill('SIGKILL')
  }
}

// ---------------------------------------------------------------- 网络

// SSRF 守卫已搬到 `services/urlGuard.ts`：`fetch_url` / `fetch_rendered` 与
// 内置浏览器必须共用同一套判定，各写一份必然漂移。这里只留 import。

interface WebResult {
  url: string
  status: number
  contentType: string
  text: string
  bytes: number
  truncated: boolean
}

/** 抓取一个 http/https 页面，输出有上限；默认拒绝内网地址，且逐跳校验重定向。 */
/**
 * 用真实浏览器渲染页面（P2-8）。
 *
 * 走 `browserCdp` 的持久化 profile：用户登录一次之后，agent 抓需要登录的
 * 页面也能拿到内容。SSRF 校验与 `fetchWeb` 一致（每一跳都查）。
 */
async function fetchRendered(targetUrl: string, maxChars: number, timeoutMs: number): Promise<string> {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    throw new ToolError('INVALID_ARGUMENTS', `无效的 URL：${targetUrl}`)
  }
  await assertPublicUrl(parsed)
  if (!isHostAllowed(parsed.hostname)) {
    throw new ToolError('NETWORK_NOT_ALLOWED', `域名不在 allowlist 内：${parsed.hostname}`, { host: parsed.hostname })
  }
  const { withBrowser } = await import('../services/browserCdp.js')
  return await withBrowser(async (browser) => {
    await browser.navigate(parsed.toString())
    // 等 DOM ready。SPA 的首屏渲染可能更晚，这里再给一个固定的宽限。
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const state = await browser.evaluate('document.readyState')
      if (state === 'complete' || state === 'interactive') break
      if (Date.now() >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const text = await browser.pageText()
    return text.length > maxChars ? text.slice(0, maxChars) : text
  })
}

async function fetchWeb(targetUrl: string, maxChars: number, timeoutMs: number): Promise<WebResult> {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    throw new ToolError('INVALID_ARGUMENTS', `无效的 URL：${targetUrl}`)
  }

  let current = parsed.toString()
  let response: Response | undefined
  for (let hop = 0; hop <= MAX_WEB_REDIRECTS; hop += 1) {
    const urlObj = new URL(current)
    // 每一跳都重新校验：`redirect: 'follow'` 会把 302 直接带到内网
    // （云元数据 / localhost），是典型的 SSRF 绕过。
    await assertPublicUrl(urlObj)
    if (!isHostAllowed(urlObj.hostname)) {
      throw new ToolError('NETWORK_NOT_ALLOWED', `域名不在 allowlist 内：${urlObj.hostname}`, {
        host: urlObj.hostname,
      })
    }
    try {
      response = await fetch(urlObj.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'Wexora-agent/0.1 (+local)', accept: 'text/html,application/xhtml+xml,text/plain,*/*' },
      })
    } catch (error) {
      if (error instanceof ToolError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolError('WEB_NETWORK_ERROR', `抓取失败（网络层）：${message}`, { url: targetUrl })
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location !== null && location.length > 0) {
        current = new URL(location, urlObj).toString()
        if (response.body !== null) await response.body.cancel().catch(() => undefined)
        continue
      }
    }
    break
  }
  if (response === undefined) {
    throw new ToolError('WEB_HTTP_ERROR', `抓取重定向超过 ${MAX_WEB_REDIRECTS} 跳`, { url: targetUrl })
  }

  const finalUrl = new URL(current)
  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok) {
    throw new ToolError('WEB_HTTP_ERROR', `抓取返回 HTTP ${response.status}`, { url: finalUrl.toString(), status: response.status })
  }
  const reader = (
    response.body as unknown as { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null
  )?.getReader()
  let text = ''
  let bytes = 0
  let truncated = false
  if (reader !== undefined) {
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      bytes += value.length
      if (text.length < maxChars) {
        text += decoder.decode(value, { stream: true })
        if (text.length > maxChars) {
          text = text.slice(0, maxChars)
          truncated = true
        }
      } else {
        truncated = true
      }
    }
    text += decoder.decode()
  } else {
    const raw = await response.text()
    bytes = raw.length
    text = raw.length > maxChars ? raw.slice(0, maxChars) : raw
    truncated = raw.length > maxChars
  }

  if (contentType.includes('html')) text = htmlToText(text)
  return { url: finalUrl.toString(), status: response.status, contentType, text, bytes, truncated }
}

/** 极简 HTML → 文本（脚本 / 样式整块去掉，标签变空白）。 */
function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?>[\s\S]*?<\/noscript>/gi, ' ')
  const text = withoutBlocks
    .replace(/<\/(p|div|br|li|tr|h[1-6]|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

interface SearchHit {
  title: string
  url: string
  snippet: string
}

/** 网页搜索：provider = duckduckgo（免 key）| endpoint（自定义 JSON）| none。 */
async function searchWeb(query: string, topK: number): Promise<{ provider: string; results: SearchHit[] }> {
  const provider = process.env.WEXORA_WEB_SEARCH_PROVIDER ?? 'duckduckgo'
  if (provider === 'none') {
    throw new ToolError('SEARCH_PROVIDER_UNCONFIGURED', '网页搜索未配置（WEXORA_WEB_SEARCH_PROVIDER=none），请设置 duckduckgo 或 endpoint')
  }
  if (provider === 'endpoint') {
    const endpoint = process.env.WEXORA_WEB_SEARCH_ENDPOINT ?? ''
    if (endpoint.trim().length === 0) {
      throw new ToolError('SEARCH_PROVIDER_UNCONFIGURED', 'WEXORA_WEB_SEARCH_PROVIDER=endpoint 但缺少 WEXORA_WEB_SEARCH_ENDPOINT')
    }
    const url = await assertToolNetworkTarget(endpoint, {
      allowPrivate: allowPrivateHosts() || process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS === '1',
    })
    url.searchParams.set('q', query)
    url.searchParams.set('top_k', String(topK))
    const response = await fetch(url.toString(), {
      signal: AbortSignal.timeout(DEFAULT_WEB_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    })
    if (!response.ok) throw new ToolError('WEB_SEARCH_FAILED', `搜索端点返回 HTTP ${response.status}`)
    const body = (await response.json()) as { results?: Array<{ title?: string; url?: string; snippet?: string }> }
    const results = (body.results ?? []).slice(0, topK).map((hit) => ({
      title: str(hit.title),
      url: str(hit.url),
      snippet: str(hit.snippet),
    }))
    return { provider: 'endpoint', results }
  }
  if (provider !== 'duckduckgo') {
    throw new ToolError('SEARCH_PROVIDER_UNCONFIGURED', `未知的搜索 provider：${provider}`)
  }
  const endpoint = process.env.WEXORA_WEB_SEARCH_URL ?? 'https://html.duckduckgo.com/html/'
  // T-11：先校验搜索端点策略；allowlist / SSRF 拒绝是确定性策略错误，绝不回退 Bing 绕过。
  await assertToolNetworkTarget(endpoint, { allowPrivate: process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS === '1' })
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(DEFAULT_WEB_TIMEOUT_MS),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Wexora-agent/0.1 (+local)' },
      body: new URLSearchParams({ q: query }).toString(),
    })
    if (!response.ok) throw new ToolError('WEB_SEARCH_FAILED', `搜索返回 HTTP ${response.status}`)
    const html = await response.text()
    return { provider: 'duckduckgo', results: parseDuckDuckGo(html, topK) }
  } catch (error) {
    if (error instanceof ToolError && (error.code === 'NETWORK_BLOCKED' || error.code === 'NETWORK_NOT_ALLOWED')) {
      throw error
    }
    // DuckDuckGo 在国内常被墙 / 反爬；自动回退到 Bing HTML，保证研究类
    // 任务至少有一条可用的检索路径。Bing 端点同样过 allowlist / SSRF 守卫。
    const fallback = await searchBing(query, topK)
    if (fallback.length > 0) return { provider: 'bing', results: fallback }
    if (error instanceof ToolError) throw error
    throw new ToolError('WEB_SEARCH_FAILED', `搜索失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Bing HTML 端点解析（DuckDuckGo 不可用时的回退）。 */
async function searchBing(query: string, topK: number): Promise<SearchHit[]> {
  const url = await assertToolNetworkTarget('https://www.bing.com/search', {
    allowPrivate: process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS === '1',
  })
  url.searchParams.set('q', query)
  url.searchParams.set('count', String(Math.min(30, Math.max(5, topK * 2))))
  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(DEFAULT_WEB_TIMEOUT_MS),
    headers: {
      accept: 'text/html',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    },
  })
  if (!response.ok) return []
  return parseBing(await response.text(), topK)
}

function parseBing(html: string, topK: number): SearchHit[] {
  const results: SearchHit[] = []
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/gi
  for (;;) {
    const match = blockRe.exec(html)
    if (match === null) break
    const block = match[0]
    const anchor = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (anchor === null) continue
    const href = anchor[1].replace(/&amp;/g, '&')
    const title = htmlToText(anchor[2]).trim()
    if (href.length === 0 || title.length === 0) continue
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    results.push({ title, url: href, snippet: snippetMatch === null ? '' : htmlToText(snippetMatch[1]).trim() })
    if (results.length >= topK) break
  }
  return results
}

/** DuckDuckGo HTML 端点解析（免 key）。 */
function parseDuckDuckGo(html: string, topK: number): SearchHit[] {
  const results: SearchHit[] = []
  const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  for (;;) {
    const match = anchorRe.exec(html)
    if (match === null) break
    const href = decodeDuckDuckGoHref(match[1])
    const title = htmlToText(match[2]).trim()
    if (href.length === 0) continue
    results.push({ title, url: href, snippet: findSnippet(html, match.index) })
    if (results.length >= topK) break
  }
  if (results.length === 0) {
    throw new ToolError('WEB_SEARCH_FAILED', '搜索页解析失败（可能是反爬挑战页），请稍后重试或改用 fetch_url')
  }
  return results
}

function decodeDuckDuckGoHref(href: string): string {
  let value = href
  if (value.startsWith('//')) value = `https:${value}`
  try {
    const url = new URL(value)
    if (url.hostname.endsWith('duckduckgo.com') && url.pathname.startsWith('/l/')) {
      const decoded = url.searchParams.get('uddg')
      if (decoded !== null && decoded.length > 0) return decoded
    }
  } catch {
    /* 原样返回 */
  }
  return value
}

function findSnippet(html: string, anchorIndex: number): string {
  const window = html.slice(anchorIndex, anchorIndex + 4_000)
  const match =
    window.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ??
    window.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i)
  return match === null ? '' : htmlToText(match[1]).trim()
}

// ---------------------------------------------------------------- JSON 结构输出

/** 校验 JSON 值是否满足一个 JSON Schema 子集，返回问题列表。 */
function validateJsonSchema(value: unknown, schema: Record<string, unknown>): string[] {
  const issues: string[] = []
  const type = schema.type
  if (type !== undefined) {
    const actual = jsonTypeOf(value)
    const allowed = Array.isArray(type) ? type : [type]
    if (!allowed.includes(actual)) issues.push(`类型应为 ${allowed.join('|')}，实际是 ${actual}`)
  }
  if (schema.enum !== undefined && Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) issues.push('值不在 enum 内')
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const key of required) {
      if (typeof key === 'string' && record[key] === undefined) issues.push(`缺少必填字段：${key}`)
    }
    if (schema.properties !== undefined && typeof schema.properties === 'object') {
      for (const [key, sub] of Object.entries(schema.properties as Record<string, Record<string, unknown>>)) {
        if (record[key] !== undefined) {
          issues.push(...validateJsonSchema(record[key], sub).map((item) => `${key}.${item}`))
        }
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined && typeof schema.items === 'object') {
    value.forEach((item, index) => {
      issues.push(...validateJsonSchema(item, schema.items as Record<string, unknown>).map((text) => `[${index}].${text}`))
    })
  }
  return issues
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 去掉 ```json ... ``` 围栏。 */
function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  const match = trimmed.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/)
  return match === null ? trimmed : match[1].trim()
}

// ---------------------------------------------------------------- 注册表

export class ToolRegistry implements ToolRunner {
  private readonly tools = new Map<string, ToolDefinition>()
  /** 当前由 MCP 注册的工具名（刷新时据此清理已消失 / 已停用的 server）。 */
  private readonly mcpToolNames = new Set<string>()
  private readonly root: string

  constructor(
    private readonly skills: SkillService,
    private readonly mcp: McpService,
    private readonly jobs: JobService,
    private readonly workflows: WorkflowService,
    options: ToolRegistryOptions = {},
  ) {
    this.root = path.resolve(
      options.root ?? process.env.WEXORA_TOOL_ROOT ?? path.join(dataDir(), 'workspace'),
    )
    this.registerBuiltins()
  }

  /** 本次调用生效的工作区根：会话 ALS 优先，否则注册表默认根。 */
  private effectiveRoot(): string {
    return TOOL_ROOT.getStore() ?? this.root
  }

  /**
   * 注册工具。
   *
   * - 同名冲突默认**不覆盖**：服务端内置工具（web_search / todo_write 等）
   *   优先于 cordis 插件注册的同名工具。dsh-tool-web / dsh-tool-todo 用的是
   *   `parameters` 而不是 `inputSchema`，直接覆盖会让 `validateArgs` 读到
   *   undefined，报「Cannot read properties of undefined (reading 'type')」。
   * - 插件需要覆盖时显式传 `{ overwrite: true }`。
   */
  register(tool: ToolDefinition, options: { overwrite?: boolean } = {}): void {
    if (this.tools.has(tool.name) && options.overwrite !== true) return
    // 兼容 cordis 的 `parameters` 字段（dsh-tool-* 插件用这套命名）。
    const inputSchema =
      tool.inputSchema ??
      (tool as unknown as { parameters?: Record<string, unknown> }).parameters ??
      { type: 'object', properties: {} }
    // 描述归一化（P3-02）：去首尾空白、折叠连续空白、限长，避免模型被
    // 超长 / 带换行的描述干扰。
    const description = tool.description.replace(/\s+/g, ' ').trim().slice(0, 4_000)
    this.tools.set(tool.name, {
      ...tool,
      inputSchema,
      description,
      schemaVersion: tool.schemaVersion ?? 1,
    })
    allowTool(tool.name)
  }

  /** 注销工具（插件卸载 / 禁用时撤掉 contributes.tools 注册的条目）。 */
  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  /** 工具名清单（agent 提示 / 前端展示用）。 */
  list(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  }

  /** 带权限信息的清单（审批帧 / 设置页用）。 */
  listWithPermissions(): Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
    category: PermissionCategory
    approval: 'never' | 'always'
    reason: string
    enabled: boolean
    schemaVersion: number
    group: string
  }> {
    return [...this.tools.values()].map((tool) => {
      const permission = effectivePermissionOf(tool.name)
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        category: permission.category,
        approval: permission.approval,
        reason: permission.reason,
        enabled: isToolAllowed(tool.name),
        schemaVersion: tool.schemaVersion ?? 1,
        group: tool.group ?? groupOf(tool.name),
      }
    })
  }

  /** 工具分组清单（P3-03）。 */
  groups(): Array<{ group: string; count: number; tools: string[] }> {
    const map = new Map<string, string[]>()
    for (const tool of this.tools.values()) {
      const group = tool.group ?? groupOf(tool.name)
      const list = map.get(group) ?? []
      list.push(tool.name)
      map.set(group, list)
    }
    return [...map.entries()]
      .map(([group, tools]) => ({ group, count: tools.length, tools: [...tools].sort() }))
      .sort((a, b) => a.group.localeCompare(b.group))
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  async run(name: string, args: Record<string, unknown>, opts?: { sessionId?: string }): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (tool === undefined) {
      return failure('UNKNOWN_TOOL', `未知工具：${name}`, { tool: name })
    }
    allowTool(name)
    // 入参校验放在审批闸门之前：模型常传错字段名 / 类型（例如
    // `todo_write {}`、`web_search {}`），如果先弹审批，用户会为一个
    // 注定失败、甚至没有参数的调用点「允许」。先校验，错误以 isError
    // 回给模型，让它自行纠正后再调一次。
    const invalid = tool.inputSchema === undefined ? undefined : validateArgs(tool.inputSchema, args ?? {})
    if (invalid !== undefined) {
      return failure('INVALID_TOOL_ARGS', invalid, { tool: name })
    }
    const gate = checkExecutionGate(name, opts?.sessionId, args)
    if (!gate.ok) {
      return failure(str(gate.code), str(gate.message), gate.details)
    }
    // 幂等读工具短 TTL 缓存；写 / 执行类不缓存。
    // 命中缓存说明没有真正执行工具，因此跳过 Pre/Post 外部钩子。
    const key = isCacheableTool(name) ? cacheKey(name, args ?? {}) : undefined
    if (key !== undefined) {
      const cached = cacheGet<ToolResult>(key)
      if (cached !== undefined) return cached
    }
    // PreToolUse 生命周期钩子：放在权限审批门禁（checkExecutionGate）之后、真实执行之前。
    // 钩子拦截以 isError（HOOK_BLOCKED）回给模型调整，不炸回合；钩子自身超时/崩溃 fail-open。
    const hookSessionId = opts?.sessionId ?? currentToolSession()
    const hookCwd = this.effectiveRoot()
    const preHook = await runPreToolHooks({
      toolName: name,
      args: args ?? {},
      cwd: hookCwd,
      ...(hookSessionId === undefined ? {} : { sessionId: hookSessionId }),
    })
    if (preHook.blocked) {
      return failure('HOOK_BLOCKED', preHook.reason ?? '已被 PreToolUse 钩子拦截', { hook: true })
    }
    try {
      const result = await this.executeWithDeadline(name, tool, args ?? {})
      if (key !== undefined && result.isError !== true) cacheSet(key, result)
      const spilled = maybeSpill(name, args ?? {}, result)
      // PostToolUse 生命周期钩子：仅工具成功时触发，把格式化 / lint 反馈附加给模型，
      // 不改动 isError 与已写入的 TTL 缓存（缓存只存工具自身结果）。
      if (result.isError !== true) {
        const postHook = await runPostToolHooks({
          toolName: name,
          args: args ?? {},
          cwd: hookCwd,
          ...(hookSessionId === undefined ? {} : { sessionId: hookSessionId }),
        })
        if (postHook.feedback.length > 0) {
          return { ...spilled, content: `${spilled.content ?? ''}${postHook.feedback}` }
        }
      }
      return spilled
    } catch (error) {
      if (error instanceof ToolError) {
        return failure(error.code, error.message, error.details)
      }
      const message = error instanceof Error ? error.message : String(error)
      return failure('TOOL_FAILED', message)
    }
  }

  /**
   * G-4：在截止时间下执行单个工具。
   *
   * - 声明了 `tool.timeoutMs` 或命中内置 `TOOL_TIMEOUTS` 时才建定时器；
   * - 到点 `controller.abort()`，`currentToolSignal()` 立即返回已中止的
   *   signal（协作式：工具自己决定是否响应）；
   * - 定时器触发但工具不响应时，`Promise.race` 仍然按截止时间返回
   *   `TOOL_TIMEOUT`（不会一直等）。
   */
  private async executeWithDeadline(
    name: string,
    tool: ToolDefinition,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const envRaw = process.env.WEXORA_TOOL_TIMEOUT_MS
    const envCap = envRaw === undefined || envRaw.trim().length === 0 ? 0 : Number(envRaw)
    const declared = tool.timeoutMs ?? TOOL_TIMEOUTS[name] ?? 0
    // 环境变量是「上限」：只把声明值往下压，永不放大——否则「生产出问题 → 调大超时掩盖问题」
    // 会成为一条合法路径。声明为 0/未声明时，env 会把「不限时」收紧成 envCap。
    const timeoutMs =
      Number.isFinite(envCap) && envCap > 0 ? Math.min(declared > 0 ? declared : envCap, envCap) : declared
    if (!(timeoutMs > 0)) return tool.run(args)

    const controller = new AbortController()
    let expired = false
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true
        controller.abort()
        reject(new ToolError('TOOL_TIMEOUT', `${name} 执行超过 ${timeoutMs}ms 截止时间`, { tool: name, timeoutMs }))
      }, timeoutMs)
      timer.unref?.()
    })
    try {
      return await runWithToolDeadline(
        { signal: controller.signal, timeoutMs, tool: name, expired: () => expired },
        () => Promise.race([tool.run(args), deadline]),
      )
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (expired) {
        throw new ToolError('TOOL_TIMEOUT', `${name} 执行超过 ${timeoutMs}ms 截止时间`, { tool: name, timeoutMs })
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * 把工具入参路径解析到当前工作区根内（越界抛 ToolError）。
   * index.ts 里注册的 office / chart / image / calendar / email 等工具
   * 都走这里，避免模型用 `..\..\Windows\...` 写到工作区外。
   */
  resolvePath(input: string): string {
    return resolveWithin(this.effectiveRoot(), str(input))
  }

  /**
   * 当前工具调用的工作区根（P0-3：git 工具需要仓库根）。
   *
   * `resolvePath('')` 会因「path 不能为空」抛错，这里给一个只读出口。
   */
  workspaceRoot(): string {
    return this.effectiveRoot()
  }

  /** 只校验入参，不执行（P3-05 预检）。 */
  validate(name: string, args: Record<string, unknown>): { ok: boolean; error?: string } {
    const tool = this.tools.get(name)
    if (tool === undefined) return { ok: false, error: `未知工具：${name}` }
    const invalid = tool.inputSchema === undefined ? undefined : validateArgs(tool.inputSchema, args ?? {})
    return invalid === undefined ? { ok: true } : { ok: false, error: invalid }
  }

  /**
   * 工具调用预检（P3-05）：不执行，返回权限闸门、参数校验、影响分析。
   * 写文件 / 编辑返回 diff；命令返回风险分级；网络返回目标。
   */
  dryRun(name: string, args: Record<string, unknown>): {
    ok: boolean
    tool: string
    valid: boolean
    error?: string
    gate: ReturnType<typeof checkExecutionGate>
    effects: string[]
    diff?: string
    risk?: { risk: string; reason: string }
    target?: string
  } {
    const tool = this.tools.get(name)
    if (tool === undefined) {
      return {
        ok: false,
        tool: name,
        valid: false,
        error: `未知工具：${name}`,
        gate: { ok: false, code: 'UNKNOWN_TOOL', message: `未知工具：${name}` },
        effects: [],
      }
    }
    const invalid = tool.inputSchema === undefined ? undefined : validateArgs(tool.inputSchema, args ?? {})
    const gate = checkExecutionGate(name, undefined, args)
    const effects: string[] = []
    let diff: string | undefined
    let risk: { risk: string; reason: string } | undefined
    let target: string | undefined
    if (name === 'write_file' || name === 'edit_file') {
      const root = this.effectiveRoot()
      const file = resolveWithin(root, str(args.path))
      target = file
      let before = ''
      try {
        if (fs.existsSync(file)) before = fs.readFileSync(file, 'utf8')
      } catch {
        /* 二进制 / 不可读 */
      }
      let after = before
      if (name === 'write_file') {
        const content = str(args.content)
        after = args.append === true ? `${before}${content}` : content
        effects.push(args.append === true ? 'append-file' : 'overwrite-file')
      } else {
        const oldText = str(args.old_string)
        const newText = str(args.new_string)
        if (oldText.length > 0) {
          after = args.replace_all === true ? before.split(oldText).join(newText) : before.replace(oldText, newText)
        }
        effects.push('edit-file')
      }
      diff = unifiedDiff(before, after).diff
    } else if (name === 'apply_patch') {
      // P2-32：apply_patch 是多文件编辑的推荐方式，之前 dryRun 落到 'call'，
      // 审批卡看不到任何 diff。这里只读计算，不落盘。
      const root = this.effectiveRoot()
      const patchText = str(args.patch)
      let ops: ReturnType<typeof opsFromEdits> = []
      try {
        ops = patchText.trim().length > 0 ? parsePatch(patchText).ops : opsFromEdits(args.edits)
      } catch {
        ops = []
      }
      const byPath = new Map<string, typeof ops>()
      for (const op of ops) {
        const list = byPath.get(op.path) ?? []
        list.push(op)
        byPath.set(op.path, list)
      }
      const diffs: string[] = []
      for (const [relative, list] of byPath) {
        let file = ''
        try {
          file = resolveWithin(root, relative)
        } catch {
          continue
        }
        let before = ''
        try {
          if (fs.existsSync(file)) before = fs.readFileSync(file, 'utf8')
        } catch {
          /* 二进制 / 不可读 */
        }
        let after = before
        for (const op of list) after = applyOpToText(op, after)
        if (before !== after) diffs.push(unifiedDiff(before, after).diff)
      }
      diff = diffs.join('\n')
      effects.push('apply-patch')
      target = ops[0]?.path
    } else if (name === 'run_command' || name === 'job_start') {
      const command = str(args.command)
      risk = classifyCommand(command)
      target = command
      effects.push('execute-command')
    } else if (name === 'web_fetch' || name === 'web_search') {
      target = str(args.url) || str(args.query)
      effects.push('network-request')
    } else if (name === 'read_file' || name === 'list_dir' || name === 'glob' || name === 'search_text') {
      effects.push('read')
    } else {
      effects.push('call')
    }
    return {
      // 预检的 ok 只表示「参数合法」；权限闸门单独看 gate.ok。
      ok: invalid === undefined,
      tool: name,
      valid: invalid === undefined,
      ...(invalid === undefined ? {} : { error: invalid }),
      gate,
      effects,
      ...(diff === undefined ? {} : { diff }),
      ...(risk === undefined ? {} : { risk }),
      ...(target === undefined ? {} : { target }),
    }
  }

  /** 把 MCP 工具按工具名注册（刷新后重建）。 */
  async registerMcpTools(): Promise<void> {
    const collected = await this.mcp.collectTools()
    const nextNames = new Set<string>()
    for (const { id, server, tool } of collected) {
      // 一律加 `mcp__<server>__` 前缀：裸名会静默覆盖同名内置工具
      // （MCP server 暴露 read_file 就会顶掉内置 read_file），
      // 模型看到的能力与实际执行的对不上。
      const name = mcpToolName(server, tool.name)
      nextNames.add(name)
      this.register({
        name,
        description: `[MCP:${server}] ${tool.description || tool.name}`,
        inputSchema: tool.inputSchema,
        run: async (args) => {
          const result = await this.mcp.callTool(id, tool.name, args, currentToolSignal())
          const normalized = normalizeMcpResult(result)
          return {
            output: normalized.output,
            content: normalized.content,
            ...(normalized.image === undefined ? {} : { image: normalized.image }),
            ...(normalized.isError
              ? { isError: true, error: { code: 'MCP_TOOL_ERROR', message: normalized.content.slice(0, 500) } }
              : {}),
          }
        },
      })
    }
    // 清理已消失 / 已停用 server 留下的旧工具：不然模型会看到一个
    // 「调用即报服务器不存在」的幽灵工具。
    for (const name of [...this.mcpToolNames]) {
      if (nextNames.has(name)) continue
      this.mcpToolNames.delete(name)
      this.tools.delete(name)
    }
    for (const name of nextNames) this.mcpToolNames.add(name)
  }

  private registerBuiltins(): void {
    this.registerLegacyTools()
    this.registerCoreTools()
  }

  /** 既有工具：skill / job_* / workflow_*（保持原行为）。 */
  private registerLegacyTools(): void {
    this.register({
      name: 'skill',
      description: '加载一个技能（写法/规范），返回其完整说明与使用步骤。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: '技能名称' } },
        required: ['name'],
      },
      run: async (args) => {
        const name = str(args.name)
        const skill = this.skills
          .list()
          .find((item) => item.name === name || item.id === name)
        if (skill === undefined) return failure('NOT_FOUND', `未找到技能：${name}`, { name })
        return success({ id: skill.id, name: skill.name, instruction: skill.instruction }, skill.instruction || skill.description)
      },
    })

    this.register({
      name: 'job_start',
      description:
        '在后台启动一个命令，立刻返回任务 id；用 job_output 读输出。' +
        '参数: command（必填）；cwd / name / timeout_ms / shell（cmd / bash / powershell）可选。' +
        'Windows 下 cmd 只支持单行；多行 / Unix 工具用 shell:"bash"。',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录（可选）' },
          name: { type: 'string', description: '任务名（可选）' },
          timeout_ms: { type: 'number', description: '超时毫秒（可选）' },
          shell: { type: 'string', enum: ['cmd', 'bash', 'powershell'], description: 'Windows 下默认 cmd；多行 / Unix 工具用 bash' },
        },
        required: ['command'],
      },
      run: async (args) => {
        const command = str(args.command).trim()
        if (command.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'command 不能为空')
        const shell = args.shell === 'bash' || args.shell === 'powershell' ? args.shell : 'cmd'
        if (process.platform === 'win32' && shell === 'cmd' && /[\r\n]/.test(command)) {
          throw new ToolError(
            'INVALID_ARGUMENTS',
            'Windows 的 cmd 不支持多行命令（只会执行第一行，且不会报错）。请传 shell:"bash" 或 shell:"powershell"，或先用 write_file 把脚本写入文件。',
          )
        }
        // P0-6：后台任务也必须限制在工作区内。之前直接传 args.cwd，缺省落
        // process.cwd()（服务器目录），等于绕过了工作区边界。
        const cwd = resolveWithin(this.effectiveRoot(), str(args.cwd) || '.')
        if (!isDir(cwd)) throw new ToolError('PATH_NOT_FOUND', `工作目录不存在：${cwd}`, { path: str(args.cwd) })
        const job = this.jobs.start(command, cwd, {
          ...(args.name === undefined ? {} : { name: str(args.name) }),
          ...(args.timeout_ms === undefined ? {} : { timeoutMs: num(args.timeout_ms, 0) }),
          shell,
        })
        return success({ id: job.id, status: job.status }, `已启动后台任务 ${job.id}`)
      },
    })

    this.register({
      name: 'job_list',
      description: '列出后台任务（默认只列运行中）。',
      inputSchema: {
        type: 'object',
        properties: { include_finished: { type: 'boolean' } },
      },
      run: async (args) => {
        const result = this.jobs.list(Boolean(args.include_finished))
        return success(result, `${result.running} 个运行中，共 ${result.total} 个`)
      },
    })

    this.register({
      name: 'job_output',
      description:
        '读取后台任务的输出；可等待其结束。参数: id；tail_bytes（尾部字节数，默认 8000）；' +
        'since_offset（从上次返回的 next_offset 继续读增量）；wait（等待结束）；timeout_ms。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          tail_bytes: { type: 'number' },
          since_offset: { type: 'number', description: '从该偏移继续读增量（上次返回的 next_offset）' },
          wait: { type: 'boolean' },
          timeout_ms: { type: 'number' },
        },
        required: ['id'],
      },
      run: async (args) => {
        const id = str(args.id)
        if (Boolean(args.wait)) {
          const job = await this.jobs.wait(id, args.timeout_ms === undefined ? 30_000 : num(args.timeout_ms, 30_000))
          const output = this.jobs.output(id, 8000)
          return success({ id, status: job.status, exit_code: job.exit_code }, output.text)
        }
        const sinceOffset =
          typeof args.since_offset === 'number' && Number.isFinite(args.since_offset)
            ? Math.max(0, Math.floor(args.since_offset))
            : undefined
        const output = this.jobs.output(
          id,
          args.tail_bytes === undefined ? 8000 : num(args.tail_bytes, 8000),
          sinceOffset,
        )
        return success(output, output.text)
      },
    })

    this.register({
      name: 'job_kill',
      description: '停止一个后台任务。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, force: { type: 'boolean' } },
        required: ['id'],
      },
      run: async (args) => {
        const job = this.jobs.stop(str(args.id), Boolean(args.force))
        return success({ id: job.id, status: job.status }, `任务 ${job.id} 已停止`)
      },
    })

    this.register({
      name: 'workflow_list',
      description: '列出全部工作流工件。',
      inputSchema: OBJECT_SCHEMA,
      run: async () => success({ workflows: this.workflows.list() }, ''),
    })

    this.register({
      name: 'workflow_run',
      description: '运行一个工作流工件，返回运行 id 与产出。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          inputs: { type: 'object', description: '工件入参' },
          session_id: { type: 'string' },
        },
        required: ['id'],
      },
      run: async (args) => {
        // P0-7：默认用当前工具所属会话，工作流节点里的写 / 执行工具才能过闸门。
        const sessionId = args.session_id === undefined ? (currentToolSession() ?? '') : str(args.session_id)
        const run = await this.workflows.run(
          str(args.id),
          (args.inputs ?? {}) as Record<string, unknown>,
          sessionId,
          currentToolSignal(),
        )
        return success(run, `工作流 ${run.workflowId} ${run.status}`)
      },
    })

    this.register({
      name: 'workflow_status',
      description: '查看一次工作流运行的结果。',
      inputSchema: {
        type: 'object',
        properties: { run_id: { type: 'string' } },
        required: ['run_id'],
      },
      run: async (args) => {
        const run = this.workflows.getRun(str(args.run_id))
        return success(run, `运行 ${run.runId}：${run.status}`)
      },
    })
  }

  /** 新增核心工具：文件 / shell / 网络 / JSON 结构输出。 */
  private registerCoreTools(): void {
    this.register({
      name: 'read_file',
      description:
        '读取工作区内纯文本文件。两种模式：' +
        '（1）行号模式（推荐）：start_line（1 起，默认 1）+ max_lines（默认 2000），返回带行号的内容；' +
        '（2）字节模式：offset + max_bytes（默认 200000，上限 1000000）。' +
        '返回尾部会提示是否截断，以及续读参数。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径，相对于工作区根目录' },
          start_line: { type: 'integer', description: '行号模式：从第几行开始读（1 起）', minimum: 1 },
          max_lines: { type: 'integer', description: '行号模式：最多读多少行，默认 2000', minimum: 1 },
          offset: { type: 'integer', description: '字节模式：从第几个字节开始读，默认 0', minimum: 0 },
          max_bytes: { type: 'integer', description: '字节模式：本次最多读多少字节，默认 200000', minimum: 1 },
          max_scan_bytes: { type: 'integer', description: '行号模式：最多扫描的字节数（默认 64MB，用于超大文件估算总行数）', minimum: 65536 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: async (args) => {
        const input = str(args.path)
        // G-2：spill 文件落在 `<dataDir>/spill/`（工作区之外），允许读——
        // 否则「超限结果 → 落盘 → 模型取回」这条链路会自相矛盾。
        const target = isSpillPath(input) ? path.resolve(input) : resolveWithin(this.effectiveRoot(), input)
        if (!isFile(target)) throw new ToolError('FILE_NOT_FOUND', `文件不存在：${target}`, { path: input })
        const size = fs.statSync(target).size
        // G-5：读成功即记录观测（后续 write/edit 的新鲜度校验依据）。
        recordObservation(target)
        const startLine = args.start_line === undefined ? undefined : Math.max(1, Math.floor(num(args.start_line, 1)))
        if (startLine !== undefined) {
          // T-15 / P2-28：行号模式按真实行号分块流式扫描，不再只读前 maxBytes 字节。
          const maxLines = clamp(num(args.max_lines, 2_000), 1, 20_000)
          const maxScanBytes = clamp(num(args.max_scan_bytes, 64 * 1024 * 1024), 65_536, 512 * 1024 * 1024)
          const selected: Array<{ no: number; text: string }> = []
          let tail = Buffer.alloc(0)
          let lineNo = 1
          let pos = 0
          const chunk = Buffer.allocUnsafe(256 * 1024)
          const consumeLine = (lineBuf: Buffer, no: number) => {
            const clean = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 13 ? lineBuf.subarray(0, lineBuf.length - 1) : lineBuf
            if (no >= startLine && selected.length < maxLines) selected.push({ no, text: clean.toString('utf-8') })
          }
          const handle = fs.openSync(target, 'r')
          try {
            for (;;) {
              if (pos >= size || pos >= maxScanBytes) break
              const toRead = Math.min(chunk.length, size - pos, maxScanBytes - pos)
              const readBytes = fs.readSync(handle, chunk, 0, toRead, pos)
              if (readBytes <= 0) break
              const slice = chunk.subarray(0, readBytes)
              if (slice.includes(0)) throw new ToolError('NOT_A_TEXT_FILE', '二进制文件无法按文本读取；图片请改用 view_image', { path: target })
              pos += readBytes
              const data = tail.length > 0 ? Buffer.concat([tail, slice]) : Buffer.from(slice)
              let idx = 0
              let nl = data.indexOf(10, idx)
              while (nl !== -1) {
                consumeLine(data.subarray(idx, nl), lineNo)
                lineNo += 1
                idx = nl + 1
                nl = data.indexOf(10, idx)
              }
              tail = idx < data.length ? Buffer.from(data.subarray(idx)) : Buffer.alloc(0)
              if (lineNo < startLine && tail.length > 1024 * 1024) tail = tail.subarray(tail.length - 1024)
            }
          } finally {
            fs.closeSync(handle)
          }
          const scanComplete = pos >= size
          if (scanComplete && tail.length > 0) {
            consumeLine(tail, lineNo)
            lineNo += 1
          }
          const totalLines = scanComplete ? (size === 0 ? 0 : lineNo - (tail.length === 0 ? 1 : 0)) : undefined
          const fromLine = selected.length > 0 ? selected[0].no : startLine
          const toLine = selected.length > 0 ? selected[selected.length - 1].no : startLine - 1
          const hasMoreSelected = selected.length >= maxLines
          const truncated = totalLines !== undefined ? toLine < totalLines : hasMoreSelected || pos < size
          const numbered = selected.map((item) => `${item.no}\t${item.text}`).join('\n')
          let content: string
          if (selected.length === 0) {
            content = totalLines !== undefined
              ? `(无匹配行：起始行 ${startLine} 超出文件总行数 ${totalLines})`
              : `(前 ${pos} 字节内未找到第 ${startLine} 行，已扫描 ${pos}/${size} 字节)`
          } else if (truncated) {
            const scope = totalLines !== undefined ? `共 ${totalLines} 行` : `已扫描 ${pos}/${size} 字节`
            content = `${numbered}\n... (已读 ${fromLine}-${toLine} 行，${scope}；用 start_line=${toLine + 1} 续读)`
          } else {
            content = numbered
          }
          return success(
            {
              path: target,
              start_line: fromLine,
              end_line: toLine,
              ...(totalLines !== undefined ? { total_lines: totalLines } : {}),
              total_bytes: size,
              scanned_bytes: pos,
              truncated,
            },
            content,
          )
        }
        const maxBytes = clamp(num(args.max_bytes, DEFAULT_READ_BYTES), 1, MAX_READ_BYTES)
        const offset = Math.max(0, Math.floor(num(args.offset, 0)))
        const start = Math.min(offset, size)
        const length = Math.min(maxBytes, size - start)
        const buffer = Buffer.alloc(length)
        const handle = fs.openSync(target, 'r')
        try {
          fs.readSync(handle, buffer, 0, length, start)
        } finally {
          fs.closeSync(handle)
        }
        if (buffer.includes(0)) throw new ToolError('NOT_A_TEXT_FILE', '二进制文件无法按文本读取；图片请改用 view_image', { path: target })
        const text = buffer.toString('utf-8')
        const end = start + length
        const truncated = end < size
        const content = truncated ? `${text}\n... (已读 ${start}-${end} / ${size} 字节，用 offset=${end} 续读)` : text
        return success({ path: target, offset: start, bytes: length, total_bytes: size, truncated }, content)
      },
    })

    // P2-29：文件元数据 / 移动 / 删除。之前删除只能走 apply_patch 的
    // delete:true，没有重命名 / 移动 / stat，模型只能绕路。
    this.register({
      name: 'stat',
      description:
        '查看工作区内文件或目录的元数据（大小 / 修改时间 / 类型）。参数: path（相对工作区根）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件或目录路径' } },
        required: ['path'],
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path))
        let info: fs.Stats
        try {
          info = fs.statSync(target)
        } catch {
          throw new ToolError('PATH_NOT_FOUND', `路径不存在：${target}`, { path: str(args.path) })
        }
        const output = {
          path: target,
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
          mtime: info.mtimeMs,
          ctime: info.ctimeMs,
        }
        recordObservation(target)
        return success(
          output,
          `${output.type} ${target} · ${info.size} 字节 · 修改于 ${new Date(info.mtimeMs).toISOString()}`,
        )
      },
    })

    this.register({
      name: 'move_file',
      description:
        '移动或重命名工作区内的文件 / 目录。参数: from / to（相对工作区根）；overwrite（可选，默认 false）。',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '源路径' },
          to: { type: 'string', description: '目标路径' },
          overwrite: { type: 'boolean', description: '目标已存在时是否覆盖，默认 false' },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
      run: async (args) => {
        const root = this.effectiveRoot()
        const from = resolveWithin(root, str(args.from))
        const to = resolveWithin(root, str(args.to))
        if (!fs.existsSync(from)) throw new ToolError('PATH_NOT_FOUND', `源路径不存在：${from}`, { path: str(args.from) })
        assertWriteAllowed(from)
        assertWriteAllowed(to)
        if (fs.existsSync(to) && args.overwrite !== true) {
          throw new ToolError('PATH_EXISTS', `目标已存在：${to}（需要覆盖请传 overwrite=true）`, { path: str(args.to) })
        }
        try {
          fs.mkdirSync(path.dirname(to), { recursive: true })
          try {
            fs.renameSync(from, to)
          } catch {
            // 跨设备移动：复制 + 删除。
            fs.cpSync(from, to, { recursive: true })
            fs.rmSync(from, { recursive: true, force: true })
          }
        } catch (error) {
          throw new ToolError('MOVE_FAILED', error instanceof Error ? error.message : String(error), { from, to })
        }
        return success({ from, to }, `已移动到 ${to}`)
      },
    })

    this.register({
      name: 'delete_file',
      description:
        '删除工作区内的文件或目录。参数: path（相对工作区根）；recursive（可选，删除目录需要 true）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要删除的路径' },
          recursive: { type: 'boolean', description: '删除目录（递归），默认 false' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path))
        if (!fs.existsSync(target)) throw new ToolError('PATH_NOT_FOUND', `路径不存在：${target}`, { path: str(args.path) })
        assertWriteAllowed(target)
        const info = fs.statSync(target)
        if (info.isDirectory() && args.recursive !== true) {
          throw new ToolError('NEEDS_RECURSIVE', `目录删除需要 recursive=true：${target}`, { path: str(args.path) })
        }
        try {
          fs.rmSync(target, { recursive: info.isDirectory(), force: false })
        } catch (error) {
          throw new ToolError('DELETE_FAILED', error instanceof Error ? error.message : String(error), { path: str(args.path) })
        }
        return success({ path: target, deleted: true }, `已删除 ${target}`)
      },
    })

    this.register({
      name: 'view_image',
      description:
        '读取工作区内的图片（PNG / JPEG / WebP / GIF）并作为图像块回给支持视觉的模型；适合查看设计稿、截图、海报。' +
        '参数: path（相对工作区根）。单张上限 5MB（Anthropic 的硬上限）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '图片路径，相对于工作区根目录' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path))
        if (!isFile(target)) throw new ToolError('FILE_NOT_FOUND', `文件不存在：${target}`, { path: str(args.path) })
        const stat = fs.statSync(target)
        // P2-34：Anthropic 拒绝 >5MB 的图像块；之前允许 8MB，模型会拿到
        // 一个上游直接报错的结果。这里提前给出可读错误。
        if (stat.size > 5 * 1024 * 1024) {
          throw new ToolError(
            'IMAGE_TOO_LARGE',
            `图片超过 5MB 限制（${(stat.size / 1024 / 1024).toFixed(1)}MB）：${target}。请先压缩或裁剪后再读。`,
            { bytes: stat.size },
          )
        }
        const ext = path.extname(target).toLowerCase()
        const mimeType =
          ext === '.png'
            ? 'image/png'
            : ext === '.jpg' || ext === '.jpeg'
              ? 'image/jpeg'
              : ext === '.webp'
                ? 'image/webp'
                : ext === '.gif'
                  ? 'image/gif'
                  : ''
        if (mimeType.length === 0) {
          throw new ToolError('UNSUPPORTED_IMAGE', `不支持的图片格式：${ext.length > 0 ? ext : '(无扩展名)'}`, { path: target })
        }
        const data = fs.readFileSync(target).toString('base64')
        return {
          output: { path: target, mimeType, bytes: stat.size },
          content: `已读取图片 ${target}（${stat.size} 字节，${mimeType}）`,
          image: { data, mimeType },
        }
      },
    })

    this.register({
      name: 'write_file',
      description: '把文本写入工作区内文件（默认覆盖，append=true 追加；自动创建父目录）。参数: path, content, append?',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目标文件路径，相对于工作区根目录' },
          content: { type: 'string', description: '要写入的文本内容' },
          append: { type: 'boolean', description: '是否追加，默认 false（覆盖）' },
          expected_hash: { type: 'string', description: '可选：写入前文件的 SHA-256，用于冲突检测' },
          expected_mtime: { type: 'number', description: '可选：写入前文件的 mtimeMs，用于冲突检测' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path))
        assertWriteAllowed(target)
        assertNoConflict(target, args)
        // G-5：写入前的新鲜度校验（read-before-write）。
        assertFresh(target, {
          allowCreate: true,
          ...(typeof args.expected_hash === 'string' ? { expectedHash: args.expected_hash } : {}),
          ...(typeof args.expected_mtime === 'number' ? { expectedMtime: args.expected_mtime } : {}),
        })
        const content = str(args.content)
        const bytes = Buffer.byteLength(content, 'utf-8')
        if (bytes > MAX_WRITE_BYTES) {
          throw new ToolError('WRITE_TOO_LARGE', `内容超过 ${MAX_WRITE_BYTES} 字节限制`, { bytes })
        }
        // P2-2：走原子写（临时文件 + rename），中途失败不会留下半截文件。
        const append = Boolean(args.append)
        // P3-42：返回 diff，供对话里的编辑卡展示「改了什么」。
        let before = ''
        try {
          if (fs.existsSync(target)) before = fs.readFileSync(target, 'utf8')
        } catch {
          /* 二进制 / 不可读 */
        }
        const after = append ? `${before}${content}` : content
        const diff = before === after ? undefined : unifiedDiff(before, after).diff
        try {
          applyChangesAtomically(this.effectiveRoot(), [
            append ? { path: str(args.path), append: content } : { path: str(args.path), content },
          ], (input) => resolveWithin(this.effectiveRoot(), input))
        } catch (error) {
          throw new ToolError('WRITE_FAILED', error instanceof Error ? error.message : String(error), { path: target })
        }
        // G-5：写成功后刷新观测，否则同一会话里连着写同一文件会被自己拦住。
        recordAfterWrite(target)
        return success(
          { path: target, bytes, chars: content.length, append, ...(diff === undefined ? {} : { diff }) },
          `已写入 ${target}（${content.length} 字符）${diff === undefined ? '' : `\n${diff}`}`,
        )
      },
    })

    this.register({
      name: 'edit_file',
      description:
        '在工作区文件中做精确字符串替换。参数: path, old_string, new_string, replace_all（可选，默认 false）。' +
        'old_string 必须唯一存在（或显式 replace_all=true）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean', default: false },
          expected_hash: { type: 'string', description: '可选：编辑前文件的 SHA-256，用于冲突检测' },
          expected_mtime: { type: 'number', description: '可选：编辑前文件的 mtimeMs，用于冲突检测' },
        },
        required: ['path', 'old_string', 'new_string'],
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path))
        assertWriteAllowed(target)
        if (!isFile(target)) throw new ToolError('FILE_NOT_FOUND', `文件不存在：${target}`, { path: str(args.path) })
        assertNoConflict(target, args)
        // G-5：编辑同样要求先读过（旧字符串本身就是观测的间接证据，但显式
        // 校验能抓住「读的是旧版本、文件已被别人改过」这种情形）。
        assertFresh(target, {
          ...(typeof args.expected_hash === 'string' ? { expectedHash: args.expected_hash } : {}),
          ...(typeof args.expected_mtime === 'number' ? { expectedMtime: args.expected_mtime } : {}),
        })
        const oldString = str(args.old_string)
        const newString = str(args.new_string)
        if (oldString.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'old_string 不能为空')
        const text = fs.readFileSync(target, 'utf-8')
        const count = text.split(oldString).length - 1
        if (count === 0) throw new ToolError('OLD_STRING_NOT_FOUND', '未找到 old_string', { path: target })
        const replaceAll = Boolean(args.replace_all)
        if (count > 1 && !replaceAll) {
          throw new ToolError('OLD_STRING_AMBIGUOUS', `old_string 出现 ${count} 次，需提供 replace_all=true 或更精确的片段`, { count })
        }
        const updated = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, newString)
        // P2-2：原子写，避免写到一半失败留下半截文件。
        try {
          applyChangesAtomically(
            this.effectiveRoot(),
            [{ path: str(args.path), content: updated }],
            (input) => resolveWithin(this.effectiveRoot(), input),
          )
        } catch (error) {
          throw new ToolError('EDIT_FAILED', error instanceof Error ? error.message : String(error), { path: target })
        }
        recordAfterWrite(target)
        const diff = text === updated ? undefined : unifiedDiff(text, updated).diff
        return success(
          {
            path: target,
            replacements: replaceAll ? count : 1,
            ...(diff === undefined ? {} : { diff }),
          },
          `已替换 ${replaceAll ? count : 1} 处内容于 ${target}${diff === undefined ? '' : `\n${diff}`}`,
        )
      },
    })

    this.register({
      name: 'apply_patch',
      description:
        '一次提交多个文件的变更，原子落盘（任一块失败则全部回滚）。两种输入二选一：' +
        'patch（Codex 风格补丁文本，`*** Begin Patch` … `*** End Patch`，支持 Update/Add/Delete File 与 @@ 块）；' +
        '或 edits（数组，每项 {path, old_string, new_string, replace_all?} 或 {path, content} 或 {path, delete:true}）。' +
        '适合跨文件重构：比逐个 edit_file 更快，也不会留下改了一半的工作区。',
      inputSchema: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'Codex 风格补丁文本' },
          edits: {
            type: 'array',
            description: '结构化变更列表',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                old_string: { type: 'string' },
                new_string: { type: 'string' },
                replace_all: { type: 'boolean' },
                content: { type: 'string' },
                delete: { type: 'boolean' },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        const root = this.effectiveRoot()
        const patchText = str(args.patch)
        const ops = patchText.trim().length > 0 ? parsePatch(patchText).ops : opsFromEdits(args.edits)
        if (ops.length === 0) {
          throw new ToolError('INVALID_ARGUMENTS', 'patch 或 edits 至少需要一个有效变更')
        }
        if (ops.length > 200) {
          throw new ToolError('TOO_MANY_CHANGES', `一次最多 200 个变更，当前 ${ops.length}`, { count: ops.length })
        }
        // G-5：逐文件校验观测新鲜度。`Add File`（目标还不存在）允许，
        // 其余（Update / Delete / 覆盖写）都要求这个文件被读过。
        for (const op of ops) {
          const target = resolveWithin(root, op.path)
          if (!fs.existsSync(target)) {
            if (op.delete === true) {
              throw new ToolError('FS_NOT_OBSERVED', `要删除的文件不存在：${target}`, { path: target })
            }
            continue
          }
          assertFresh(target, { allowCreate: false })
        }
        // 逐条校验路径与写范围，全部通过才落盘。
        const resolve = (input: string): string => {
          const target = resolveWithin(root, input)
          assertWriteAllowed(target)
          return target
        }
        try {
          const { changes } = applyChangesAtomically(root, ops, resolve)
          for (const change of changes) {
            if (change.op.delete !== true) recordAfterWrite(change.target)
          }
          const diffs = changes
            .filter((change) => change.before !== change.after)
            .map((change) => unifiedDiff(change.before, change.after).diff)
            .filter((diff) => diff.length > 0)
          return success(
            {
              files: changes.map((change) => ({
                path: change.target,
                existed: change.existed,
                deleted: change.op.delete === true,
              })),
              diffs,
            },
            `已应用 ${changes.length} 个文件的变更${diffs.length === 0 ? '' : `\n${diffs.join('\n')}`}`,
          )
        } catch (error) {
          throw new ToolError('PATCH_FAILED', error instanceof Error ? error.message : String(error))
        }
      },
    })

    this.register({
      name: 'wait_for_change',
      description:
        '等待某个条件成立，成立或超时后返回。用于「启动 dev server 后等端口就绪」「等构建产物生成」。' +
        '三种条件二选一：path（文件 mtime / 大小变化）、port（TCP 端口可连接）、process（进程退出，传 pid）。' +
        '参数: path / port / host（默认 127.0.0.1）/ timeout_ms（默认 30000，上限 300000）/ interval_ms（默认 500）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要监视的文件（相对工作区根）' },
          port: { type: 'number', description: '要等待的 TCP 端口' },
          host: { type: 'string', description: '端口所在主机，默认 127.0.0.1' },
          pid: { type: 'integer', description: '等待该进程退出（进程不存在即成立）' },
          timeout_ms: { type: 'number', description: '超时毫秒，默认 30000' },
          interval_ms: { type: 'number', description: '轮询间隔，默认 500' },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        const timeoutMs = clamp(num(args.timeout_ms, 30_000), 100, MAX_SHELL_TIMEOUT_MS)
        const intervalMs = clamp(num(args.interval_ms, 500), 50, 10_000)
        const target = typeof args.path === 'string' && args.path.trim().length > 0 ? resolveWithin(this.effectiveRoot(), args.path) : undefined
        const port = typeof args.port === 'number' ? args.port : undefined
        const pid = typeof args.pid === 'number' && Number.isFinite(args.pid) ? Math.floor(args.pid) : undefined
        const host = typeof args.host === 'string' && args.host.trim().length > 0 ? args.host.trim() : '127.0.0.1'
        if (target === undefined && port === undefined && pid === undefined) {
          throw new ToolError('INVALID_ARGUMENTS', 'path / port / pid 至少提供一个')
        }
        const started = Date.now()
        const initial = target === undefined ? undefined : statSignature(target)
        const probe = async (): Promise<boolean> => {
          if (target !== undefined) {
            const next = statSignature(target)
            if (next === undefined || initial === undefined) return next !== undefined && initial === undefined
            return next !== initial
          }
          if (port !== undefined) return portProbe(host, port)
          // P2-31：进程退出。`kill(pid, 0)` 只探测存在性，不发信号。
          try {
            process.kill(pid as number, 0)
            return false
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH'
          }
        }
        for (;;) {
          if (await probe()) {
            return success(
              { waited_ms: Date.now() - started, path: target, port, pid },
              `条件已成立（等待 ${Date.now() - started}ms）`,
            )
          }
          if (Date.now() - started >= timeoutMs) {
            throw new ToolError('WAIT_TIMEOUT', `等待超时（${timeoutMs}ms）`, {
              path: target,
              port,
              pid,
              waited_ms: Date.now() - started,
            })
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs))
        }
      },
    })

    this.register({
      name: 'list_dir',
      description: '列出工作区内目录内容。参数: path（可选，默认工作区根），recursive（可选），max_entries（可选，默认 1000）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          recursive: { type: 'boolean', default: false },
          max_entries: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        const target = resolveWithin(this.effectiveRoot(), str(args.path) || '.')
        if (!fs.existsSync(target)) throw new ToolError('PATH_NOT_FOUND', `路径不存在：${target}`, { path: str(args.path) })
        if (isFile(target)) return success({ path: target, entries: [], count: 0, truncated: false }, target)
        const recursive = Boolean(args.recursive)
        const maxEntries = clamp(num(args.max_entries, MAX_LIST_ENTRIES), 1, MAX_LIST_ENTRIES)
        const entries: Array<{ name: string; type: string; size?: number }> = []
        let truncated = false
        if (recursive) {
          const walked = walkFiles(this.effectiveRoot(), target, { maxEntries, skipIgnoreDirs: true })
          for (const rel of walked.files) entries.push({ name: rel, type: 'file' })
          truncated = walked.truncated
        } else {
          const dirents = fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
          for (const entry of dirents) {
            if (entries.length >= maxEntries) {
              truncated = true
              break
            }
            if (entry.isDirectory()) entries.push({ name: `${entry.name}/`, type: 'dir' })
            else if (entry.isFile()) {
              let size: number | undefined
              try {
                size = fs.statSync(path.join(target, entry.name)).size
              } catch {
                size = undefined
              }
              entries.push({ name: entry.name, type: 'file', ...(size === undefined ? {} : { size }) })
            }
          }
        }
        const body = entries.length === 0
          ? '(空目录)'
          : entries.map((item) => `${item.name}${item.type === 'file' && item.size !== undefined ? ` (${item.size}B)` : ''}`).join('\n')
        // G-5：列目录也是一次观测（模型据此判断「文件还不存在，可以新建」）。
        recordObservation(target)
        return success({ path: target, entries, count: entries.length, truncated }, body)
      },
    })

    this.register({
      name: 'glob',
      description:
        '按通配符在工作区内查找文件。参数: pattern（如 **/*.py）；path（可选，默认工作区根）；limit（可选，默认 100）。' +
        '默认跳过 node_modules / data / dist 等目录。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '如 **/*.py、*.md' },
          path: { type: 'string' },
          limit: { type: 'integer', default: 100, minimum: 1 },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      run: async (args) => {
        const pattern = str(args.pattern)
        if (pattern.trim().length === 0) throw new ToolError('INVALID_ARGUMENTS', 'pattern 不能为空')
        const base = resolveWithin(this.effectiveRoot(), str(args.path) || '.')
        if (!isDir(base)) throw new ToolError('PATH_NOT_FOUND', `目录不存在：${base}`, { path: str(args.path) })
        const limit = clamp(num(args.limit, 100), 1, MAX_GLOB_MATCHES)
        const walked = walkFiles(this.effectiveRoot(), base, { glob: pattern, maxEntries: limit, skipIgnoreDirs: true })
        return success(
          { pattern, path: base, matches: walked.files, count: walked.files.length, truncated: walked.truncated },
          walked.files.length === 0 ? '(无匹配)' : walked.files.join('\n'),
        )
      },
    })

    this.register({
      name: 'search_text',
      description:
        '在工作区文件内容里搜索文本或正则，返回 `路径:行号` 与命中内容。' +
        '参数: pattern（必填）；path（可选）；glob（按文件名过滤）；regex（默认 false，按字面量）；' +
        'case_sensitive（默认 false）；context_lines（0-10）；max_results（默认 100）；max_file_bytes（默认 2000000）；' +
        'timeout_ms（默认 5000，上限 30000）。返回的 path 为相对 base 的 posix 路径，另附 abs_path。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要搜索的文本或正则' },
          path: { type: 'string' },
          glob: { type: 'string', description: '文件名过滤，如 **/*.py' },
          regex: { type: 'boolean', default: false },
          case_sensitive: { type: 'boolean', default: false },
          context_lines: { type: 'integer', minimum: 0, maximum: 10 },
          max_results: { type: 'integer', default: 100, minimum: 1 },
          max_file_bytes: { type: 'integer', minimum: 1024 },
          timeout_ms: { type: 'integer', minimum: 50, maximum: 30000, default: 5000 },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      run: async (args) => {
        const pattern = str(args.pattern)
        if (pattern.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'pattern 不能为空')
        const base = resolveWithin(this.effectiveRoot(), str(args.path) || '.')
        if (!fs.existsSync(base)) throw new ToolError('PATH_NOT_FOUND', `路径不存在：${base}`, { path: str(args.path) })
        const useRegex = Boolean(args.regex)
        const caseSensitive = Boolean(args.case_sensitive)
        let expression: RegExp
        try {
          expression = new RegExp(useRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')
        } catch (error) {
          throw new ToolError('INVALID_REGEX', `正则表达式无效：${error instanceof Error ? error.message : String(error)}`)
        }
        const maxResults = clamp(num(args.max_results, DEFAULT_SEARCH_RESULTS), 1, MAX_SEARCH_RESULTS)
        const maxFileBytes = clamp(num(args.max_file_bytes, MAX_FILE_BYTES), 1024, MAX_FILE_BYTES)
        const contextLines = clamp(Math.floor(num(args.context_lines, 0)), 0, 10)
        const globPattern = str(args.glob).trim()
        // T-16：path 支持指向单个文件，此时相对路径基准取其所在目录。
        const singleFile = fs.statSync(base).isFile()
        const searchBase = singleFile ? path.dirname(base) : base
        const walked = singleFile
          ? { files: [path.basename(base)], truncated: false }
          : walkFiles(this.effectiveRoot(), searchBase, {
              glob: globPattern.length === 0 ? undefined : globPattern,
              maxEntries: MAX_LIST_ENTRIES,
              skipIgnoreDirs: true,
            })
        const timeoutMs = clamp(num(args.timeout_ms, 5_000), 50, 30_000)
        // T-16：正则匹配放到 worker_threads 执行，超时 terminate，避免 ReDoS 卡死主进程事件循环。
        const workerSource = [
          "const { parentPort, workerData } = require('node:worker_threads');",
          'const re = new RegExp(workerData.source, workerData.flags);',
          "parentPort.on('message', (msg) => {",
          '  const out = [];',
          '  let reachedLimit = false;',
          '  for (const file of msg.files) {',
          '    if (out.length >= msg.maxResults) { reachedLimit = true; break; }',
          '    const lines = file.content.split(/\\r?\\n/);',
          '    for (let i = 0; i < lines.length; i++) {',
          '      if (out.length >= msg.maxResults) { reachedLimit = true; break; }',
          '      re.lastIndex = 0;',
          '      if (!re.test(lines[i])) continue;',
          '      const s = Math.max(0, i - msg.contextLines);',
          '      const e = Math.min(lines.length - 1, i + msg.contextLines);',
          '      const text = lines.slice(s, e + 1).map((l, k) => (s + k + 1) + ": " + l).join("\\n");',
          '      out.push({ path: file.path, line: i + 1, text });',
          '    }',
          '    if (out.length >= msg.maxResults) break;',
          '  }',
          '  parentPort.postMessage({ id: msg.id, matches: out, reachedLimit });',
          '});',
        ].join('\n')
        const results: Array<{ path: string; abs_path: string; line: number; text: string }> = []
        let truncated = walked.truncated
        const absByRel = new Map<string, string>()
        for (const rel of walked.files) {
          const full = path.join(searchBase, rel)
          absByRel.set(rel.split(path.sep).join('/'), full)
        }
        let batch: Array<{ path: string; content: string }> = []
        let batchBytes = 0
        const { Worker } = await import('node:worker_threads')
        const worker = new Worker(workerSource, {
          eval: true,
          workerData: { source: expression.source, flags: caseSensitive ? '' : 'i' },
        })
        let nextId = 1
        const pending = new Map<number, { resolve: (v: { matches: typeof results; reachedLimit: boolean }) => void; reject: (e: unknown) => void }>()
        worker.on('message', (msg: { id: number; matches: typeof results; reachedLimit: boolean }) => {
          const entry = pending.get(msg.id)
          if (entry === undefined) return
          pending.delete(msg.id)
          entry.resolve({ matches: msg.matches, reachedLimit: msg.reachedLimit })
        })
        worker.on('error', (err) => {
          for (const entry of pending.values()) entry.reject(new ToolError('SEARCH_FAILED', '搜索 worker 异常：' + err.message))
          pending.clear()
        })
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          void worker.terminate()
          for (const entry of pending.values()) {
            entry.reject(new ToolError('TIMEOUT', `search_text 超过 ${timeoutMs}ms 已终止（疑似正则回溯爆炸）`))
          }
          pending.clear()
        }, timeoutMs)
        const flush = async (): Promise<void> => {
          if (batch.length === 0 || results.length >= maxResults) return
          const current = batch
          batch = []
          batchBytes = 0
          const id = nextId++
          const reply = await new Promise<{ matches: typeof results; reachedLimit: boolean }>((resolve, reject) => {
            pending.set(id, { resolve, reject })
            worker.postMessage({ id, files: current, maxResults: maxResults - results.length, contextLines })
          })
          for (const m of reply.matches) results.push({ ...m, abs_path: absByRel.get(m.path) ?? path.join(searchBase, m.path) })
          if (reply.reachedLimit || results.length >= maxResults) truncated = true
        }
        try {
          for (const rel of walked.files) {
            if (results.length >= maxResults || timedOut) {
              if (results.length >= maxResults) truncated = true
              break
            }
            const full = path.join(searchBase, rel)
            let content: string
            try {
              if (fs.statSync(full).size > maxFileBytes) continue
              content = fs.readFileSync(full, 'utf-8')
            } catch {
              continue
            }
            const relPosix = rel.split(path.sep).join('/')
            batch.push({ path: relPosix, content })
            batchBytes += content.length
            if (batch.length >= 32 || batchBytes >= 4 * 1024 * 1024) await flush()
          }
          await flush()
        } finally {
          clearTimeout(timer)
          void worker.terminate()
        }
        const body = results.map((item) => `${item.path}:${item.line}\n${item.text}`).join('\n\n')
        return success(
          { pattern, path: base, glob: globPattern, count: results.length, results, truncated },
          body.length === 0 ? '(无匹配)' : body,
        )
      },
    })

    this.register({
      name: 'run_command',
      description:
        '在工作区内执行一条 shell 命令，返回 stdout / stderr / 退出码。' +
        '参数: command（必填）；cwd（可选，相对工作区根）；timeout_ms（可选，默认 60000，上限 300000）；' +
        'max_output_bytes（可选，默认 60000）；env（可选，附加环境变量）；' +
        'shell（可选：cmd / bash / powershell，默认 cmd）；' +
        'background（可选，true 时转后台任务并立刻返回 job_id，用 job_output 轮询）。' +
        'Windows 下 cmd 只支持单行；需要多行脚本或 grep/tail 等 Unix 工具时传 shell:"bash"，' +
        'PowerShell 脚本传 shell:"powershell"。此操作需要人工审批。',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录，相对工作区根' },
          timeout_ms: { type: 'number', description: '超时毫秒，默认 60000', minimum: 1 },
          max_output_bytes: { type: 'integer', description: '单路输出上限，默认 60000', minimum: 1 },
          env: { type: 'object', description: '附加环境变量（键值均为字符串）', additionalProperties: { type: 'string' } },
          shell: { type: 'string', enum: ['cmd', 'bash', 'powershell'], description: 'Windows 下默认 cmd；多行 / Unix 工具用 bash' },
          background: { type: 'boolean', description: '转后台任务（长构建 / 测试 / 服务），立刻返回 job_id' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      run: async (args) => {
        const command = str(args.command).trim()
        if (command.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'command 不能为空')
        if (command.includes('\u0000')) throw new ToolError('INVALID_ARGUMENTS', 'command 含非法字符')
        const cwd = resolveWithin(this.effectiveRoot(), str(args.cwd) || '.')
        if (!isDir(cwd)) throw new ToolError('PATH_NOT_FOUND', `工作目录不存在：${cwd}`, { path: str(args.cwd) })
        const shell = args.shell === 'bash' || args.shell === 'powershell' ? args.shell : 'cmd'
        // P2-4：长任务统一入口。`background: true` 直接转后台任务，agent 用
        // job_output 轮询，不必把 300s 的同步上限当成硬天花板。
        if (args.background === true) {
          if (process.platform === 'win32' && shell === 'cmd' && /[\r\n]/.test(command)) {
            throw new ToolError(
              'INVALID_ARGUMENTS',
              'Windows 的 cmd 不支持多行命令。请传 shell:"bash" 或 shell:"powershell"。',
            )
          }
          const job = this.jobs.start(command, cwd, {
            ...(args.timeout_ms === undefined ? {} : { timeoutMs: num(args.timeout_ms, 0) }),
            shell,
            sessionId: currentToolSession() ?? '',
            workspaceRoot: this.effectiveRoot(),
          })
          return success(
            { job_id: job.id, status: job.status, command, cwd },
            `已转后台任务 ${job.id}（用 job_output 读取输出）`,
          )
        }
        const timeoutMs = clamp(num(args.timeout_ms, DEFAULT_SHELL_TIMEOUT_MS), 1, MAX_SHELL_TIMEOUT_MS)
        const maxOutput = clamp(num(args.max_output_bytes, DEFAULT_SHELL_OUTPUT_BYTES), 1, MAX_SHELL_OUTPUT_BYTES)
        const env: Record<string, string> = {}
        if (args.env !== undefined && typeof args.env === 'object' && args.env !== null && !Array.isArray(args.env)) {
          for (const [key, value] of Object.entries(args.env as Record<string, unknown>)) env[key] = str(value)
        }
        // G-1：按会话访问模式决定写入限制。`danger-full-access` 不加限制；
        // `workspace-write` 只允许写工作区根（外加一个私有临时目录）；
        // `read-only` 不允许写任何位置。辅助进程缺失 / 旧版本时
        // `sandboxWriteArgs` 返回空数组，退化为今天的 Job-Object-only。
        const sessionId = currentToolSession() ?? ''
        const accessMode = getSessionAccessMode(sessionId)
        const sessionSandbox = getSessionSandbox(sessionId)
        const sandboxEnabledOverride =
          sessionSandbox === 'none' ? false : sessionSandbox === 'full' ? true : undefined
        const sandboxWrite =
          accessMode === 'danger-full-access'
            ? []
            : sandboxWriteArgs({
                mode: accessMode,
                workspaceRoot: this.effectiveRoot(),
                sessionId,
              })
        const outcome = await runShell(
          command,
          cwd,
          timeoutMs,
          maxOutput,
          env,
          currentToolSignal(),
          shell,
          sandboxWrite,
          sandboxEnabledOverride,
        )
        const isError = outcome.timedOut || outcome.exitCode !== 0
        const errorMessage = outcome.timedOut ? `命令超时（${timeoutMs}ms）` : `命令退出码 ${outcome.exitCode}`
        let content = [outcome.stdout, outcome.stderr].filter((part) => part.length > 0).join('\n')
        if (isError && content.trim().length === 0) content = errorMessage
        // 成功但无输出：明确告诉模型「执行了、没输出」，避免它把空结果
        // 当成调用失败或静默跳过。
        if (!isError && content.trim().length === 0) content = '（命令执行成功，无输出）'
        // P2-30：截断必须让模型看见。之前只写在 output.truncated 里，模型
        // 拿到半截输出却以为命令跑完了。
        if (outcome.truncated) {
          content += `\n... (输出已截断，单路上限 ${maxOutput} 字节；需要完整结果请调大 max_output_bytes 或改用 background 任务 + job_output)`
        }
        return {
          output: {
            command,
            cwd,
            exit_code: outcome.exitCode,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            timed_out: outcome.timedOut,
            truncated: outcome.truncated,
          },
          content,
          isError,
          ...(isError
            ? {
                error: {
                  code: outcome.timedOut ? 'TIMEOUT' : 'COMMAND_FAILED',
                  message: errorMessage,
                  details: { exit_code: outcome.exitCode, timed_out: outcome.timedOut },
                },
              }
            : {}),
        }
      },
    })

    this.register({
      name: 'web_fetch',
      description:
        '读取一个网页的正文（HTML 自动转纯文本）。参数: url（必填，http/https）；max_chars（可选，默认 20000）；' +
        'timeout_ms（可选，默认 20000）；render（可选，true 时用真实浏览器渲染，适合 SPA / 需要登录态的页面）。' +
        '默认拒绝内网 / 回环地址。此操作需要人工审批。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要读取的网页地址' },
          max_chars: { type: 'integer', minimum: 1 },
          timeout_ms: { type: 'number', minimum: 1 },
          render: { type: 'boolean', description: '用真实浏览器渲染（SPA / 登录态），默认 false' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      run: async (args) => {
        const url = str(args.url).trim()
        if (url.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'url 不能为空')
        const maxChars = clamp(num(args.max_chars, DEFAULT_WEB_CHARS), 1, MAX_WEB_CHARS)
        const timeoutMs = clamp(num(args.timeout_ms, DEFAULT_WEB_TIMEOUT_MS), 1, MAX_WEB_TIMEOUT_MS)
        // P2-8：render=true 走 CDP。复用持久化 profile，用户登录一次之后
        // agent 抓需要登录的页面也能拿到内容。
        if (args.render === true) {
          try {
            const text = await fetchRendered(url, maxChars, timeoutMs)
            return success({ url, text, bytes: text.length, truncated: text.length >= maxChars, rendered: true }, text)
          } catch (error) {
            throw new ToolError('RENDER_FAILED', error instanceof Error ? error.message : String(error), { url })
          }
        }
        const page = await fetchWeb(url, maxChars, timeoutMs)
        const content = page.truncated ? `${page.text}\n... (已截断，共 ${page.bytes} 字节)` : page.text
        return success(page, content)
      },
    })

    this.register({
      name: 'web_search',
      description:
        '在互联网上搜索信息，返回标题 / 链接 / 摘要。参数: query（必填，例如 {"query":"关键词"}）；top_k（可选，默认 5，最多 20）。' +
        'provider 由 WEXORA_WEB_SEARCH_PROVIDER 决定（duckduckgo 免 key / endpoint 自定义 JSON / none）；' +
        'duckduckgo 失败时自动回退 Bing HTML。此操作需要人工审批。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，尽量具体' },
          top_k: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      run: async (args) => {
        const query = str(args.query).trim()
        if (query.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'query 不能为空')
        const topK = clamp(Math.floor(num(args.top_k, 5)), 1, 20)
        const { provider, results } = await searchWeb(query, topK)
        const body = results.map((hit, index) => `${index + 1}. ${hit.title}\n   ${hit.url}\n   ${hit.snippet}`).join('\n')
        return success(
          { provider, query, count: results.length, results },
          body.length === 0 ? `(搜索「${query}」无结果)` : `找到 ${results.length} 条结果（ provider：${provider} ）：\n${body}`,
        )
      },
    })

    this.register({
      name: 'json_output',
      description:
        '把结构化数据解析并输出为 JSON（可带 JSON Schema 校验）。参数: value（JSON 文本，可含 ```json 围栏）；' +
        'schema（可选，JSON Schema 子集：type / required / properties / items / enum）。校验失败会以错误回给模型。',
      inputSchema: {
        type: 'object',
        properties: {
          value: { type: 'string', description: 'JSON 文本' },
          schema: { type: 'object', description: '可选的 JSON Schema（子集）' },
        },
        required: ['value'],
        additionalProperties: false,
      },
      run: async (args) => {
        const raw = str(args.value)
        if (raw.trim().length === 0) throw new ToolError('INVALID_ARGUMENTS', 'value 不能为空')
        let data: unknown
        try {
          data = JSON.parse(stripCodeFence(raw))
        } catch (error) {
          throw new ToolError('INVALID_JSON', `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`, { value: raw.slice(0, 200) })
        }
        let validated = false
        const schema = args.schema
        if (schema !== undefined && typeof schema === 'object' && schema !== null && !Array.isArray(schema)) {
          const issues = validateJsonSchema(data, schema as Record<string, unknown>)
          if (issues.length > 0) {
            throw new ToolError('SCHEMA_MISMATCH', `JSON Schema 校验失败：${issues.join('；')}`, { issues })
          }
          validated = true
        }
        return success({ data, schema_validated: validated }, JSON.stringify(data, null, 2))
      },
    })




  }

}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * P6-09：MCP 工具结果归一化。
 *
 * MCP `tools/call` 的返回是 `{ content: [{type:'text'|'image'|'resource'}], isError?, structuredContent? }`，
 * 直接 `JSON.stringify` 会让模型看到一坨协议壳。这里把 text 块拼成正文，
 * image / resource 给可读标记，`isError` 透传成工具级错误。
 */
export function normalizeMcpResult(result: unknown): {
  output: unknown
  content: string
  isError: boolean
  image?: { data: string; mimeType: string }
} {
  if (result === null || typeof result !== 'object') {
    return { output: result, content: stringify(result), isError: false }
  }
  const record = result as Record<string, unknown>
  const parts: string[] = []
  // P2-34：MCP 图片块之前只变成 `[image mime]` 文本，模型看不到图。
  // 取第一张图作为图像块回灌（与 view_image 同一路径）。
  let image: { data: string; mimeType: string } | undefined
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item === null || typeof item !== 'object') continue
      const block = item as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (block.type === 'image') {
        const data = typeof block.data === 'string' ? block.data : ''
        const mimeType = typeof block.mimeType === 'string' ? block.mimeType : 'image/png'
        if (data.length > 0 && image === undefined) image = { data, mimeType }
        parts.push(`[image ${mimeType}]`)
      } else if (block.type === 'resource') {
        const resource = block.resource as Record<string, unknown> | undefined
        const uri = typeof resource?.uri === 'string' ? resource.uri : ''
        const text = typeof resource?.text === 'string' ? resource.text : ''
        parts.push(text.length > 0 ? text : `[resource ${uri}]`)
      } else if (typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  if (parts.length === 0 && record.structuredContent !== undefined) {
    parts.push(stringify(record.structuredContent))
  }
  const text = parts.join('\n')
  return {
    output: result,
    content: text.length > 0 ? text : stringify(result),
    isError: record.isError === true,
    ...(image === undefined ? {} : { image }),
  }
}

/** MCP 工具名 -> 注册名（server / tool 里的空白与分隔符收成下划线）。 */
/** 工具分组（P3-03）：按名称前缀推断，插件/MCP 可显式覆盖。 */
function groupOf(name: string): string {
  if (name.startsWith('mcp__')) return 'mcp'
  if (name.startsWith('job_') || name === 'run_command' || name === 'run_interactive' || name.startsWith('job_')) return 'shell'
  if (name.startsWith('workflow_')) return 'automation'
  if (name.startsWith('web_')) return 'network'
  if (name === 'design_render' || name === 'image_generate' || name === 'chart_svg' || name === 'image_svg') return 'design'
  if (name.startsWith('browser_')) return 'browser'
  if (name.startsWith('window_') || name.startsWith('mouse_') || name === 'type_text' || name === 'key_press' || name === 'screenshot' || name === 'screen_record' || name === 'computer_use') return 'computer'
  if (name.startsWith('office_') || name === 'sheet_calc' || name === 'document_ingest') return 'office'
  if (name === 'read_file' || name === 'view_image' || name === 'write_file' || name === 'edit_file' || name === 'list_dir' || name === 'glob' || name === 'search_text') {
    return 'files'
  }
  if (name === 'todo_write' || name === 'ask_user_question' || name === 'plan_mode' || name === 'goal' || name === 'json_mode' || name === 'json_output' || name === 'task' || name === 'memory_remember') {
    return 'agent'
  }
  return 'other'
}

function slugToolName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.length > 0 ? cleaned : 'unnamed'
}

/** P1-8：MCP 工具名统一前缀，避免与内置工具重名 */
export function mcpToolPrefix(server: string): string {
  return `mcp__${slugToolName(server)}__`
}

function mcpToolName(server: string, tool: string): string {
  return `${mcpToolPrefix(server)}${slugToolName(tool)}`
}



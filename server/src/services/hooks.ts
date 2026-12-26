/**
 * 生命周期钩子（PreToolUse / PostToolUse）服务。
 *
 * 配置文件（JSON，形状 `{ "version": 1, "hooks": [...] }`，读取时兼容裸数组）：
 *   - 用户全局：`~/.wexora/hooks.json`（可用 `WEXORA_USER_HOOKS_FILE` 覆盖，便于测试隔离）；
 *   - 项目级：`<项目根>/.wexora/hooks.json`（项目根按 `findInstructionRoot` 解析）。
 *
 * 安全与稳定性边界（务必保持）：
 *   1. 双门槛：全局开关 `wexora-hooks.enabled` 默认 false，且配置了 enabled 的规则才执行；
 *   2. 钩子挂载在 `registry.run` 的权限审批门禁（`checkExecutionGate`）之后，绝不绕过审批；
 *   3. `read-only` 会话跳过外部 shell 钩子（防借钩子绕过只读沙箱写文件）并记 skip 审计；
 *   4. PreToolUse 只有「退出码 2」或「stdout JSON decision:'block' / block:true /
 *      hookSpecificOutput.permissionDecision:'deny'」才拦截；超时 / 其它非零退出 / 启动失败一律 fail-open；
 *   5. 所有外部进程都有超时与输出上限、stdin EPIPE 防护、Windows 进程树终止，Promise 必定 resolve；
 *   6. PostToolUse 只在工具成功后触发，反馈文本有总长上限，不改动 `isError` 与缓存语义。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { atomicWriteFileSync } from '../utils/atomic-write.js'
import { findInstructionRoot } from './instructionFiles.js'
import { getSessionAccessMode } from './toolPermissions.js'

export type HookEvent = 'PreToolUse' | 'PostToolUse'

export interface HookRule {
  id: string
  event: HookEvent
  matcher: string
  command: string
  timeoutMs: number
  enabled: boolean
}

export type HookAuditOutcome = 'allow' | 'block' | 'error' | 'timeout' | 'skip'

export interface HookAuditEntry {
  id: string
  time: string
  event: HookEvent
  toolName: string
  sessionId?: string
  hookId: string
  command: string
  exitCode: number | null
  durationMs: number
  outcome: HookAuditOutcome
  reason?: string
}

export interface HookCommandRun {
  exitCode: number | null
  durationMs: number
  timedOut: boolean
  stdout: string
  stderr: string
  spawnError?: string
}

export interface HooksSnapshot {
  globalEnabled: boolean
  cwd: string
  userFile: string
  projectFile: string | null
  userHooks: HookRule[]
  projectHooks: HookRule[]
  userError?: string
  projectError?: string
  audit: HookAuditEntry[]
}

const MAX_RULES_PER_FILE = 50
const MAX_MATCH_RULES_PER_RUN = 5
const MAX_COMMAND_CHARS = 1_000
const MAX_MATCHER_CHARS = 200
const DEFAULT_TIMEOUT_MS = 5_000
const MIN_TIMEOUT_MS = 500
const MAX_TIMEOUT_MS = 30_000
const MAX_STREAM_CHARS = 16 * 1024
const MAX_POST_FEEDBACK_CHARS = 2_000
const MAX_REASON_CHARS = 600
const AUDIT_CAPACITY = 80

const auditBuffer: HookAuditEntry[] = []
let auditSeq = 0

let globalEnabledProvider: () => boolean = () => false

/** 注入全局总开关读取器（由 index.ts 读 `wexora-hooks.enabled`）；未注入时默认关闭。 */
export function setHooksGlobalEnabledProvider(fn: (() => boolean) | undefined): void {
  globalEnabledProvider = fn ?? (() => false)
}

export function isHooksGlobalEnabled(): boolean {
  try {
    return globalEnabledProvider() === true
  } catch {
    return false
  }
}

export function listHookAudit(): HookAuditEntry[] {
  return auditBuffer.map((entry) => ({ ...entry }))
}

export function clearHookAudit(): void {
  auditBuffer.length = 0
}

function pushAudit(entry: Omit<HookAuditEntry, 'id' | 'time'>): void {
  auditSeq += 1
  auditBuffer.unshift({
    ...entry,
    id: `ha-${Date.now().toString(36)}-${auditSeq}`,
    time: new Date().toISOString(),
  })
  if (auditBuffer.length > AUDIT_CAPACITY) auditBuffer.length = AUDIT_CAPACITY
}

export function userHooksFile(): string {
  const override = process.env.WEXORA_USER_HOOKS_FILE
  if (override !== undefined && override.trim().length > 0) return path.resolve(override.trim())
  return path.join(os.homedir(), '.wexora', 'hooks.json')
}

export function projectHooksFile(cwd: string): string {
  return path.join(findInstructionRoot(cwd), '.wexora', 'hooks.json')
}

export function clampHookTimeout(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)))
}

function cleanId(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim().slice(0, 64) : ''
  return text.length > 0 ? text : fallback
}

/** 宽松归一化单条规则（用于读盘：非法条目返回 null 跳过）。 */
export function normalizeHookRule(raw: unknown, index: number): HookRule | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const event = rec.event === 'PostToolUse' ? 'PostToolUse' : rec.event === 'PreToolUse' ? 'PreToolUse' : null
  const command = typeof rec.command === 'string' ? rec.command.trim() : ''
  if (event === null || command.length === 0 || command.length > MAX_COMMAND_CHARS) return null
  const matcherRaw = typeof rec.matcher === 'string' ? rec.matcher.trim() : ''
  return {
    id: cleanId(rec.id, `hook-${index + 1}`),
    event,
    matcher: matcherRaw.slice(0, MAX_MATCHER_CHARS),
    command,
    timeoutMs: clampHookTimeout(rec.timeoutMs),
    enabled: rec.enabled !== false,
  }
}

/** 严格校验保存载荷：不静默丢弃用户的非法行，直接抛出中文原因给前端展示。 */
export function validateHooksForSave(raw: unknown): HookRule[] {
  if (!Array.isArray(raw)) throw new Error('hooks 必须是数组')
  if (raw.length > MAX_RULES_PER_FILE) throw new Error(`钩子数量不能超过 ${MAX_RULES_PER_FILE} 条`)
  const seenIds = new Set<string>()
  const result: HookRule[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    const rec = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    if (rec.event !== 'PreToolUse' && rec.event !== 'PostToolUse') {
      throw new Error(`第 ${i + 1} 条钩子的事件类型无效（只能是 PreToolUse 或 PostToolUse）`)
    }
    const command = typeof rec.command === 'string' ? rec.command.trim() : ''
    if (command.length === 0) throw new Error(`第 ${i + 1} 条钩子的命令（command）不能为空`)
    if (command.length > MAX_COMMAND_CHARS) throw new Error(`第 ${i + 1} 条钩子的命令超过 ${MAX_COMMAND_CHARS} 字符上限`)
    const matcher = typeof rec.matcher === 'string' ? rec.matcher.trim() : ''
    if (matcher.length > MAX_MATCHER_CHARS) throw new Error(`第 ${i + 1} 条钩子的匹配表达式超过 ${MAX_MATCHER_CHARS} 字符上限`)
    if (matcher.length > 0) compileMatcher(matcher) // 提前触发一次解析确保不会卡死
    const rule = normalizeHookRule(rec, i)
    if (rule === null) throw new Error(`第 ${i + 1} 条钩子格式无效`)
    let id = rule.id
    while (seenIds.has(id)) id = `${id}-${i + 1}`
    seenIds.add(id)
    result.push({ ...rule, id })
  }
  return result
}

export function serializeHooksDocument(hooks: ReadonlyArray<HookRule>): string {
  return `${JSON.stringify({ version: 1, hooks }, null, 2)}\n`
}

export function parseHooksDocument(text: string): { hooks: HookRule[]; error?: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { hooks: [], error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).hooks)
      ? ((parsed as Record<string, unknown>).hooks as unknown[])
      : null
  if (list === null) return { hooks: [], error: '配置文件格式应为 { "hooks": [...] } 或数组' }
  const hooks: HookRule[] = []
  for (const item of list.slice(0, MAX_RULES_PER_FILE)) {
    const rule = normalizeHookRule(item, hooks.length)
    if (rule !== null) hooks.push(rule)
  }
  return { hooks }
}

function readHooksFile(file: string): { hooks: HookRule[]; error?: string } {
  try {
    if (!fs.existsSync(file)) return { hooks: [] }
    return parseHooksDocument(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return { hooks: [], error: error instanceof Error ? error.message : String(error) }
  }
}

function compileMatcher(matcher: string): RegExp | null {
  const m = matcher.trim()
  if (m.length === 0) return null
  try {
    const slashForm = /^\/([\s\S]+)\/([a-z]*)$/.exec(m)
    if (slashForm !== null) {
      const flags = (slashForm[2] ?? '').replace(/[^dgimsuvy]/g, '')
      return new RegExp(slashForm[1] ?? '', flags)
    }
    return new RegExp(m)
  } catch {
    return null
  }
}

/** matcher 为空匹配全部；否则按正则匹配工具名（支持 /pat/i），非法正则回退为大小写无关子串匹配。 */
export function matchToolName(matcher: string, toolName: string): boolean {
  const m = matcher.trim()
  if (m.length === 0) return true
  const regex = compileMatcher(m)
  if (regex !== null) return regex.test(toolName)
  return toolName.toLowerCase().includes(m.toLowerCase())
}

/** 合并项目级与用户级规则（项目优先；同事件同命令去重；按工具名筛选后最多取前 5 条）。 */
export function selectMatchingHooks(
  projectHooks: ReadonlyArray<HookRule>,
  userHooks: ReadonlyArray<HookRule>,
  event: HookEvent,
  toolName: string,
): HookRule[] {
  const merged: HookRule[] = []
  const seenCommands = new Set<string>()
  for (const rule of [...projectHooks, ...userHooks]) {
    if (!rule.enabled || rule.event !== event) continue
    if (!matchToolName(rule.matcher, toolName)) continue
    const dedupeKey = `${rule.event}\0${rule.command}`
    if (seenCommands.has(dedupeKey)) continue
    seenCommands.add(dedupeKey)
    merged.push(rule)
    if (merged.length >= MAX_MATCH_RULES_PER_RUN) break
  }
  return merged
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t.length > 0) return t
  }
  return ''
}

/** PreToolUse 判定：退出码 2 或 stdout JSON 显式 block/deny 才拦截，其余 fail-open。 */
export function evaluatePreHookOutput(run: HookCommandRun): { block: boolean; reason?: string } {
  if (run.timedOut || run.spawnError !== undefined) return { block: false }
  const out = run.stdout.trim()
  if (out.startsWith('{')) {
    try {
      const parsed = JSON.parse(out) as Record<string, unknown>
      const specific =
        parsed.hookSpecificOutput !== null && typeof parsed.hookSpecificOutput === 'object'
          ? (parsed.hookSpecificOutput as Record<string, unknown>)
          : undefined
      const deniedByJson =
        parsed.decision === 'block' ||
        parsed.block === true ||
        specific?.permissionDecision === 'deny'
      if (deniedByJson) {
        const reasonRaw =
          (typeof parsed.reason === 'string' && parsed.reason) ||
          (typeof parsed.message === 'string' && parsed.message) ||
          (typeof specific?.permissionDecisionReason === 'string' && specific.permissionDecisionReason) ||
          ''
        const fallback = firstNonEmptyLine(run.stderr) || '已被 PreToolUse 钩子按 JSON 决策拦截'
        return { block: true, reason: truncate(reasonRaw || fallback, MAX_REASON_CHARS) }
      }
    } catch {
      /* stdout 不是合法 JSON 时忽略，继续看退出码 */
    }
  }
  if (run.exitCode === 2) {
    const reason = run.stderr.trim() || out || '钩子以退出码 2 拦截了本次工具调用'
    return { block: true, reason: truncate(reason, MAX_REASON_CHARS) }
  }
  return { block: false }
}

/** PostToolUse 反馈汇总：只挑有 stdout / stderr / 非零退出码的运行，总长限制在 2000 字内。 */
export function formatPostHookFeedback(
  entries: ReadonlyArray<{ rule: HookRule; run: HookCommandRun }>,
): string {
  const sections: string[] = []
  for (const { rule, run } of entries) {
    const stdout = run.stdout.trim()
    const stderr = run.stderr.trim()
    const failed = run.exitCode !== 0 && run.exitCode !== null
    if (!run.timedOut && run.spawnError === undefined && stdout.length === 0 && stderr.length === 0 && !failed) continue
    const status = run.timedOut
      ? '超时'
      : run.spawnError !== undefined
        ? `启动失败（${run.spawnError}）`
        : `退出码 ${run.exitCode ?? 'null'}`
    const bodyParts: string[] = []
    if (stdout.length > 0) bodyParts.push(stdout)
    if (stderr.length > 0) bodyParts.push(stderr)
    const body = truncate(bodyParts.join('\n'), 900)
    const section = `• ${rule.command}（${status}）${body.length > 0 ? `\n${body}` : ''}`
    sections.push(section)
  }
  if (sections.length === 0) return ''
  const full = `\n\n---\n[PostToolUse 钩子反馈]（钩子只追加校验/格式化信息，不改变上面的工具执行结果）\n${sections.join('\n\n')}`
  if (full.length <= MAX_POST_FEEDBACK_CHARS) return full
  return `${full.slice(0, MAX_POST_FEEDBACK_CHARS - 16)}\n…（钩子输出已截断）`
}

export interface HookPayload {
  sessionId?: string
  toolName: string
  args: Record<string, unknown>
  cwd: string
  event: HookEvent
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  try {
    if (process.platform === 'win32' && pid !== undefined) {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => {})
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* 进程已退出 */
    }
  }
}

/** 执行一次外部钩子命令；任何异常 / 超时 / 进程 error 都 resolve 结果，绝不 reject 或悬挂。 */
export function runHookCommand(
  rule: Pick<HookRule, 'command' | 'timeoutMs'>,
  payload: HookPayload,
): Promise<HookCommandRun> {
  const timeoutMs = clampHookTimeout(rule.timeoutMs)
  return new Promise<HookCommandRun>((resolve) => {
    const startedAt = Date.now()
    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''
    let spawnError: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve({
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut,
        stdout: truncate(stdout, MAX_STREAM_CHARS),
        stderr: truncate(stderr, MAX_STREAM_CHARS),
        ...(spawnError === undefined ? {} : { spawnError }),
      })
    }

    let child: ChildProcess
    try {
      const env = {
        ...process.env,
        WEXORA_HOOK_EVENT: payload.event,
        WEXORA_TOOL_NAME: payload.toolName,
        WEXORA_SESSION_ID: payload.sessionId ?? '',
        WEXORA_TOOL_ARGS: truncate(JSON.stringify(payload.args ?? {}), 16 * 1024),
      }
      child = spawn(rule.command, {
        shell: true,
        cwd: payload.cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      })
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error)
      finish(null)
      return
    }

    timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
      finish(child.exitCode)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return
      stdout += chunk.toString()
      if (stdout.length > MAX_STREAM_CHARS * 2) stdout = stdout.slice(0, MAX_STREAM_CHARS)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return
      stderr += chunk.toString()
      if (stderr.length > MAX_STREAM_CHARS * 2) stderr = stderr.slice(0, MAX_STREAM_CHARS)
    })
    child.on('error', (error) => {
      spawnError = error.message
      finish(null)
    })
    child.on('close', (code) => {
      finish(code)
    })

    // 钩子脚本不读 stdin 直接退出时，Windows 上 write 会触发 EPIPE；必须挂 error 监听防止未捕获异常。
    child.stdin?.on('error', () => {})
    try {
      child.stdin?.write(JSON.stringify(payload), 'utf8', () => {
        try {
          child.stdin?.end()
        } catch {
          /* stdin 已关闭 */
        }
      })
    } catch {
      try {
        child.stdin?.end()
      } catch {
        /* ignore */
      }
    }
  })
}

function loadScopedHooks(cwd?: string): { userHooks: HookRule[]; projectHooks: HookRule[]; userError?: string; projectError?: string } {
  const user = readHooksFile(userHooksFile())
  const projectFile = cwd !== undefined && cwd.trim().length > 0 ? projectHooksFile(cwd) : null
  const project = projectFile !== null ? readHooksFile(projectFile) : { hooks: [] }
  return {
    userHooks: user.hooks,
    projectHooks: project.hooks,
    ...(user.error === undefined ? {} : { userError: user.error }),
    ...(project.error === undefined ? {} : { projectError: project.error }),
  }
}

function isReadOnlySession(sessionId?: string): boolean {
  if (sessionId === undefined || sessionId.length === 0) return false
  try {
    return getSessionAccessMode(sessionId) === 'read-only'
  } catch {
    return false
  }
}

function cwdOrFallback(cwd: string): string {
  try {
    if (cwd.trim().length > 0 && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) return cwd
  } catch {
    /* fall through */
  }
  return os.tmpdir()
}

/** PreToolUse 钩子链：命中即短路返回 blocked；任何内部异常 fail-open 放行。 */
export async function runPreToolHooks(input: {
  toolName: string
  args: Record<string, unknown>
  cwd: string
  sessionId?: string
}): Promise<{ blocked: boolean; reason?: string; ran: number }> {
  try {
    if (!isHooksGlobalEnabled()) return { blocked: false, ran: 0 }
    const scoped = loadScopedHooks(input.cwd)
    const matched = selectMatchingHooks(scoped.projectHooks, scoped.userHooks, 'PreToolUse', input.toolName)
    if (matched.length === 0) return { blocked: false, ran: 0 }
    if (isReadOnlySession(input.sessionId)) {
      pushAudit({
        event: 'PreToolUse',
        toolName: input.toolName,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        hookId: 'system-read-only',
        command: matched[0]!.command,
        exitCode: null,
        durationMs: 0,
        outcome: 'skip',
        reason: '只读（read-only）会话跳过外部钩子，防止绕过只读沙箱',
      })
      return { blocked: false, ran: 0 }
    }
    const cwd = cwdOrFallback(input.cwd)
    let ran = 0
    for (const rule of matched) {
      const run = await runHookCommand(rule, {
        event: 'PreToolUse',
        toolName: input.toolName,
        args: input.args,
        cwd,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      })
      ran += 1
      const decision = evaluatePreHookOutput(run)
      const outcome: HookAuditOutcome = run.timedOut
        ? 'timeout'
        : run.spawnError !== undefined || (run.exitCode !== 0 && run.exitCode !== 2)
          ? 'error'
          : decision.block
            ? 'block'
            : 'allow'
      pushAudit({
        event: 'PreToolUse',
        toolName: input.toolName,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        hookId: rule.id,
        command: rule.command,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        outcome,
        ...(decision.block
          ? { reason: decision.reason }
          : run.timedOut
            ? { reason: `超过 ${rule.timeoutMs}ms 未结束，已终止并放行（fail-open）` }
            : run.spawnError !== undefined
              ? { reason: run.spawnError }
              : {}),
      })
      if (decision.block) {
        return {
          blocked: true,
          reason: `PreToolUse 钩子拦截：${decision.reason ?? '未给出原因'}`,
          ran,
        }
      }
    }
    return { blocked: false, ran }
  } catch (error) {
    return { blocked: false, reason: error instanceof Error ? error.message : String(error), ran: 0 }
  }
}

/** PostToolUse 钩子链：仅在工具成功后由 registry 调用，返回要附加给模型的文本反馈。 */
export async function runPostToolHooks(input: {
  toolName: string
  args: Record<string, unknown>
  cwd: string
  sessionId?: string
}): Promise<{ feedback: string; ran: number }> {
  try {
    if (!isHooksGlobalEnabled()) return { feedback: '', ran: 0 }
    const scoped = loadScopedHooks(input.cwd)
    const matched = selectMatchingHooks(scoped.projectHooks, scoped.userHooks, 'PostToolUse', input.toolName)
    if (matched.length === 0) return { feedback: '', ran: 0 }
    if (isReadOnlySession(input.sessionId)) {
      pushAudit({
        event: 'PostToolUse',
        toolName: input.toolName,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        hookId: 'system-read-only',
        command: matched[0]!.command,
        exitCode: null,
        durationMs: 0,
        outcome: 'skip',
        reason: '只读（read-only）会话跳过外部钩子',
      })
      return { feedback: '', ran: 0 }
    }
    const cwd = cwdOrFallback(input.cwd)
    const results: Array<{ rule: HookRule; run: HookCommandRun }> = []
    for (const rule of matched) {
      const run = await runHookCommand(rule, {
        event: 'PostToolUse',
        toolName: input.toolName,
        args: input.args,
        cwd,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      })
      results.push({ rule, run })
      const outcome: HookAuditOutcome = run.timedOut
        ? 'timeout'
        : run.spawnError !== undefined || (run.exitCode !== 0 && run.exitCode !== null)
          ? 'error'
          : 'allow'
      pushAudit({
        event: 'PostToolUse',
        toolName: input.toolName,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        hookId: rule.id,
        command: rule.command,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        outcome,
        ...(run.timedOut
          ? { reason: `超过 ${rule.timeoutMs}ms 未结束（fail-open）` }
          : run.spawnError !== undefined
            ? { reason: run.spawnError }
            : {}),
      })
    }
    return { feedback: formatPostHookFeedback(results), ran: results.length }
  } catch {
    return { feedback: '', ran: 0 }
  }
}

export function getHooksSnapshot(input: { cwd?: string; globalEnabled?: boolean }): HooksSnapshot {
  const cwd = typeof input.cwd === 'string' && input.cwd.trim().length > 0 ? path.resolve(input.cwd.trim()) : ''
  const userFile = userHooksFile()
  const projectFile = cwd.length > 0 ? projectHooksFile(cwd) : null
  const user = readHooksFile(userFile)
  const project = projectFile !== null ? readHooksFile(projectFile) : { hooks: [] }
  return {
    globalEnabled: input.globalEnabled ?? isHooksGlobalEnabled(),
    cwd,
    userFile,
    projectFile,
    userHooks: user.hooks,
    projectHooks: project.hooks,
    ...(user.error === undefined ? {} : { userError: user.error }),
    ...(project.error === undefined ? {} : { projectError: project.error }),
    audit: listHookAudit(),
  }
}

export function saveHooksPayload(input: {
  scope: unknown
  cwd?: string
  hooks: unknown
}): { saved: true; file: string; hooks: HookRule[] } {
  const list = validateHooksForSave(input.hooks)
  if (input.scope === 'user') {
    const file = userHooksFile()
    atomicWriteFileSync(file, serializeHooksDocument(list))
    return { saved: true, file, hooks: list }
  }
  if (input.scope === 'project') {
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
    if (cwd.length === 0) throw new Error('保存项目钩子需要提供有效的项目目录（cwd）')
    const resolved = path.resolve(cwd)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`项目目录不存在或不是文件夹：${resolved}`)
    }
    const file = projectHooksFile(resolved)
    atomicWriteFileSync(file, serializeHooksDocument(list))
    return { saved: true, file, hooks: list }
  }
  throw new Error('scope 必须是 user 或 project')
}

/** 测试运行：用户在界面显式点击「测试运行」时执行一次命令，不进入工具执行链也不写工具结果。 */
export async function testRunHook(input: {
  command: unknown
  timeoutMs?: unknown
  event?: unknown
  toolName?: unknown
  cwd?: string
  sessionId?: string
}): Promise<{
  exitCode: number | null
  durationMs: number
  timedOut: boolean
  stdout: string
  stderr: string
  block: boolean
  reason?: string
}> {
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  if (command.length === 0) throw new Error('测试命令不能为空')
  if (command.length > MAX_COMMAND_CHARS) throw new Error(`测试命令不能超过 ${MAX_COMMAND_CHARS} 字符`)
  const timeoutMs = clampHookTimeout(input.timeoutMs)
  const event: HookEvent = input.event === 'PostToolUse' ? 'PostToolUse' : 'PreToolUse'
  const toolName = typeof input.toolName === 'string' && input.toolName.trim().length > 0 ? input.toolName.trim().slice(0, 80) : 'write_file'
  const cwd = cwdOrFallback(typeof input.cwd === 'string' ? input.cwd : '')
  const run = await runHookCommand({ command, timeoutMs }, {
    event,
    toolName,
    args: { path: 'src/example.ts', content: '// hook test payload\n' },
    cwd,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
  })
  const decision = event === 'PreToolUse' ? evaluatePreHookOutput(run) : { block: false }
  return {
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    stdout: run.stdout,
    stderr: run.stderr,
    block: decision.block,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
  }
}

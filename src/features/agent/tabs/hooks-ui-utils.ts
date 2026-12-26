/**
 * HooksTab 纯数据类型与草稿辅助（不依赖 DOM / CSS / React，方便 node 环境单测）。
 */

export type HookEvent = 'PreToolUse' | 'PostToolUse'
export type HookScope = 'project' | 'user'

export interface HookRule {
  id: string
  event: HookEvent
  matcher: string
  command: string
  timeoutMs: number
  enabled: boolean
}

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
  outcome: 'allow' | 'block' | 'error' | 'timeout' | 'skip'
  reason?: string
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

export interface HookTestResult {
  exitCode: number | null
  durationMs: number
  timedOut: boolean
  stdout: string
  stderr: string
  block: boolean
  reason?: string
}

export function createEmptyHookRule(event: HookEvent = 'PreToolUse'): HookRule {
  const suffix = Math.random().toString(36).slice(2, 7)
  return {
    id: `hook-${Date.now().toString(36)}-${suffix}`,
    event,
    matcher: '',
    command: '',
    timeoutMs: 5000,
    enabled: true,
  }
}

/** 跨平台零引号示例（避免 Windows cmd / POSIX sh 引号转义差异）。 */
export function sampleHookRules(): HookRule[] {
  return [
    {
      id: 'post-echo-feedback',
      event: 'PostToolUse',
      matcher: 'write_file|edit_file',
      command: 'echo post-hook-checked',
      timeoutMs: 5000,
      enabled: true,
    },
    {
      id: 'pre-echo-allow',
      event: 'PreToolUse',
      matcher: 'run_command',
      command: 'echo pre-hook-observed',
      timeoutMs: 5000,
      enabled: true,
    },
  ]
}

export function cloneHookRules(rules: ReadonlyArray<HookRule>): HookRule[] {
  return rules.map((r) => ({ ...r }))
}

export function normalizeTimeoutInput(raw: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 5000
  return Math.min(30_000, Math.max(500, Math.floor(n)))
}

export function formatAuditClock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

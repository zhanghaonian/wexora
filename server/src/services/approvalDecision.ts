/**
 * 审批决策的纯函数工具（B2）。
 *
 * 只依赖纯 JS（不碰 fs / dataFile），方便直接单测，也保持 `plans.ts` 依赖图干净。
 */

export type ApprovalDecisionScope = 'once' | 'session-similar' | 'always-similar'

export function parseApprovalScope(value: unknown): ApprovalDecisionScope {
  if (value === 'session-similar' || value === 'always-similar') return value
  return 'once'
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_ARGS_BYTES = 128 * 1024

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 24) throw new Error('嵌套层级过深')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('参数包含非有限数字')
    return value
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue
      out[key] = sanitizeValue(item, depth + 1)
    }
    return out
  }
  throw new Error('参数包含不可序列化的值（仅支持 JSON 类型）')
}

export function sanitizeModifiedArgs(value: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  if (!isPlainObject(value)) return { ok: false, message: 'modifiedArgs 必须是 JSON 对象' }
  try {
    const clean = sanitizeValue(value, 0) as Record<string, unknown>
    const size = Buffer.byteLength(JSON.stringify(clean), 'utf8')
    if (size > MAX_ARGS_BYTES) return { ok: false, message: '修改后的参数超过 128KB 上限' }
    return { ok: true, args: clean }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => isDeepEqual(item, b[i]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && isDeepEqual(a[k], b[k]))
  }
  return false
}

/**
 * 把用户在审批卡里编辑过的参数合并回「未脱敏的真实入参」：
 *
 * - 前端拿到的是 `approval.arguments`（敏感字段经 `redactValue` 打成掩码的快照）；
 * - 若某字段在编辑后仍与脱敏快照完全一致、而真实值与快照不同 → 说明用户没改这个密钥字段，
 *   必须保留 `originalArgs` 里的真实值，绝不能把 `***` 写回工具执行器；
 * - 用户在编辑器里新增或改动的字段（与快照不同）采用新值；用户在编辑器里删掉的字段不保留。
 */
export function mergeApprovedArgs(
  originalArgs: Record<string, unknown>,
  snapshotArgs: Record<string, unknown> | undefined,
  editedArgs: Record<string, unknown>,
): Record<string, unknown> {
  const snapshot = snapshotArgs ?? {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(editedArgs)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    if (
      Object.prototype.hasOwnProperty.call(snapshot, key) &&
      isDeepEqual(value, snapshot[key]) &&
      !isDeepEqual(snapshot[key], originalArgs[key])
    ) {
      out[key] = originalArgs[key]
    } else {
      out[key] = value
    }
  }
  return out
}

export interface ApprovalRiskInfo {
  level: 'low' | 'medium' | 'high'
  label: string
  summary: string
}

/** 给审批卡头部生成统一的中文风险等级与一句话影响说明（优先用命令分级结果）。 */
export function describeApprovalRisk(input: {
  toolName: string
  reason?: string
  target?: string
  effects?: string[]
  risk?: { risk: string; reason: string }
}): ApprovalRiskInfo {
  const effects = input.effects ?? []
  const text = `${input.toolName} ${input.target ?? ''} ${effects.join(' ')}`.toLowerCase()

  if (input.risk !== undefined) {
    const r = input.risk.risk === 'high' ? 'high' : input.risk.risk === 'medium' ? 'medium' : 'low'
    return {
      level: r,
      label: r === 'high' ? '高风险' : r === 'medium' ? '中风险' : '低风险',
      summary: input.risk.reason,
    }
  }
  if (/\brm\s+-rf\b|\bformat\b|\bdel\s+\/[sq]\b|remove-item.*-recurse|drop\s+table/i.test(String(input.reason ?? '') + ' ' + JSON.stringify(input.target ?? ''))) {
    return { level: 'high', label: '高风险', summary: '涉及删除或不可轻易撤销的系统/文件操作' }
  }
  if (input.toolName === 'write_file' || effects.some((e) => /overwrite|write/i.test(e))) {
    return { level: 'medium', label: '中风险', summary: '将覆写文件内容，原有内容可能被替换' }
  }
  if (input.toolName === 'edit_file' || input.toolName === 'apply_patch' || effects.some((e) => /edit|patch/i.test(e))) {
    return { level: 'medium', label: '中风险', summary: '将修改已有文件内容' }
  }
  if (/run_command|job_start|exec|command/i.test(input.toolName) || text.includes('execute-command')) {
    return { level: 'medium', label: '中风险', summary: '将在本机执行命令，可能改变环境或文件状态' }
  }
  if (effects.some((e) => /network|request/i.test(e)) || /^https?:/i.test(input.target ?? '')) {
    return { level: 'low', label: '低风险', summary: '将访问外部网络地址并发送请求' }
  }
  return {
    level: 'low',
    label: '低风险',
    summary: input.reason !== undefined && input.reason.trim().length > 0 ? input.reason.trim().slice(0, 120) : '调用工具产生预期操作',
  }
}

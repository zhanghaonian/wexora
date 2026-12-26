/**
 * 审批卡纯函数工具（B2 前端）：回执构造、JSON 编辑校验、风险徽标与规则标签。
 */

export type ApprovalScopeChoice = 'once' | 'session-similar' | 'always-similar'

export interface ApprovalDetailLike {
  toolName: string
  reason?: string
  target?: string
  diff?: string
  effects?: string[]
  risk?: { risk: string; reason: string }
  arguments?: Record<string, unknown>
}

export function parseArgsDraft(draft: string): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  try {
    const parsed: unknown = JSON.parse(draft)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: '参数必须是 JSON 对象（外层为 {}）' }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch (err) {
    return { ok: false, message: `JSON 语法错误：${err instanceof Error ? err.message : String(err)}` }
  }
}

export function buildApprovalValue(input: {
  sessionId: string
  approvalId: string
  approve: boolean
  scope: ApprovalScopeChoice
  snapshotArgs: Record<string, unknown> | undefined
  editedDraft: string
  editing: boolean
}): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  const base: Record<string, unknown> = {
    sessionId: input.sessionId,
    approvalId: input.approvalId,
    outcome: input.approve ? 'allowed-once' : 'rejected',
  }
  if (!input.approve) return { ok: true, value: base }

  base.decisionScope = input.scope
  if (input.editing) {
    const parsed = parseArgsDraft(input.editedDraft)
    if (!parsed.ok) return { ok: false, message: parsed.message }
    const dirty = JSON.stringify(parsed.value) !== JSON.stringify(input.snapshotArgs ?? {})
    if (dirty) base.modifiedArgs = parsed.value
  }
  return { ok: true, value: base }
}

export function approvalRiskBadge(detail: ApprovalDetailLike | undefined, fallbackToolName: string): { level: 'low' | 'medium' | 'high'; label: string; summary: string } {
  const tool = detail?.toolName ?? fallbackToolName
  const reason = detail?.reason ?? ''
  const risk = detail?.risk
  if (risk !== undefined) {
    const level = risk.risk === 'high' ? 'high' : risk.risk === 'medium' ? 'medium' : 'low'
    return { level, label: level === 'high' ? '高风险' : level === 'medium' ? '中风险' : '低风险', summary: risk.reason }
  }
  if (/rm\s+-rf|remove-item.*-recurse|format\b/i.test(reason) || /rm\s+-rf/i.test(String(detail?.target ?? ''))) {
    return { level: 'high', label: '高风险', summary: '包含删除或强破坏性操作，执行后难以撤销' }
  }
  if (tool === 'write_file' || tool === 'edit_file' || tool === 'apply_patch') {
    return { level: 'medium', label: '中风险', summary: '将修改工作区文件内容，执行前请确认 diff 范围' }
  }
  if (/run_command|exec|bash|shell/i.test(tool)) {
    return { level: 'medium', label: '中风险', summary: '将在本机执行 shell 命令，可能修改文件或环境' }
  }
  return { level: 'low', label: '低风险', summary: reason.slice(0, 100) || '本次调用影响范围有限' }
}

/** 截断超长命令展示，保留首尾以便看清管道符两端的实际动作。 */
export function displayTarget(target: string, max = 180): string {
  if (target.length <= max) return target
  return `${target.slice(0, Math.floor(max * 0.6))} … ${target.slice(-Math.floor(max * 0.3))}`
}

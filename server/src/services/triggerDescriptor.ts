/**
 * A-7：统一「触发描述」类型与解析/描述（scheduler / botAutomations / triggers 共用）。
 */
import { describeCron, parseCron } from './cron.js'

export type TriggerDescriptorKind = 'cron' | 'interval' | 'rrule' | 'event' | 'webhook' | 'file'

export interface TriggerDescriptor {
  kind: TriggerDescriptorKind
  /** cron 表达式 / interval（如 30m）/ rrule 表达式。 */
  expr?: string
  timeZone?: string
  /** event / file 类型的事件名或路径过滤。 */
  event?: string
  path?: string
}

/** 解析并校验触发描述：非法 cron 直接抛出可读错误（如「周字段超出范围」）。 */
export function parseTriggerDescriptor(input: { kind: string; expr?: string; timeZone?: string; event?: string; path?: string }): TriggerDescriptor {
  const kind = input.kind as TriggerDescriptorKind
  if (!['cron', 'interval', 'rrule', 'event', 'webhook', 'file'].includes(kind)) {
    throw new Error(`未知触发类型：${input.kind}`)
  }
  const expr = typeof input.expr === 'string' ? input.expr.trim() : ''
  if (kind === 'cron') {
    parseCron(expr)
  } else if (kind === 'interval') {
    if (!/^\d+\s*[smhd]$/i.test(expr)) throw new Error(`interval 表达式非法：${input.expr ?? ''}`)
  } else if (kind === 'rrule') {
    if (expr.length === 0 || !expr.startsWith('FREQ=')) throw new Error(`rrule 表达式非法：${input.expr ?? ''}`)
  } else if (kind === 'event' && (input.event === undefined || input.event.length === 0)) {
    throw new Error('event 触发必须提供 event 名称')
  } else if (kind === 'file' && (input.path === undefined || input.path.length === 0)) {
    throw new Error('file 触发必须提供 path')
  }
  return {
    kind,
    ...(expr.length > 0 ? { expr } : {}),
    ...(input.timeZone !== undefined && input.timeZone.trim().length > 0 ? { timeZone: input.timeZone.trim() } : {}),
    ...(input.event !== undefined ? { event: input.event } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
  }
}

/** 人类可读的触发描述（三域共用）。 */
export function describeTrigger(input: TriggerDescriptor): string {
  switch (input.kind) {
    case 'cron': {
      const base = describeCron(parseCron(input.expr ?? ''))
      return input.timeZone !== undefined ? `${base}（时区 ${input.timeZone}）` : base
    }
    case 'interval':
      return `每 ${input.expr ?? ''}`
    case 'rrule':
      return `规则 ${input.expr ?? ''}`
    case 'event':
      return `事件 ${input.event ?? ''}`
    case 'webhook':
      return 'Webhook 触发'
    case 'file':
      return `文件变化 ${input.path ?? ''}`
  }
}

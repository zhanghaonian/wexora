/**
 * B3：Needs Me 收件箱纯逻辑（标签、摘要、等待时长、排序去重），与 DOM 解耦便于单测。
 */

import type { QuestionItemLike } from './question-card-utils'

export type NeedsMeItem =
  | {
      kind: 'question'
      key: string
      sessionId: string
      sessionTitle: string
      rpcId: string
      questions: QuestionItemLike[]
      detached: boolean
      createdAt: number
    }
  | {
      kind: 'approval'
      key: string
      sessionId: string
      sessionTitle: string
      approvalId: string
      rpcId?: string
      toolName: string
      target?: string
      reason?: string
      risk?: string
      createdAt: number
    }

export const TOOL_SHORT_LABELS: Record<string, string> = {
  run_command: '执行命令',
  write_file: '写入文件',
  edit_file: '修改文件',
  apply_patch: '应用补丁',
  web_fetch: '访问网页',
  web_search: '联网搜索',
  git_commit: 'Git 提交',
  plan_mode: '计划审批',
}

export function needsMeBadge(item: NeedsMeItem): { label: string; tone: 'question' | 'detached' | 'approval' } {
  if (item.kind === 'approval') return { label: '审批', tone: 'approval' }
  if (item.detached) return { label: '后台待答', tone: 'detached' }
  return { label: '提问', tone: 'question' }
}

export function needsMeSummary(item: NeedsMeItem): string {
  if (item.kind === 'question') {
    const first = item.questions[0]?.question ?? '提问'
    return item.questions.length > 1 ? `${first}（共 ${item.questions.length} 题）` : first
  }
  const tool = TOOL_SHORT_LABELS[item.toolName] ?? item.toolName
  const target = item.target ?? item.reason ?? ''
  return target.length > 0 ? `${tool} · ${target}` : tool
}

export function formatWaitingAge(createdAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - createdAt) / 1000))
  if (seconds < 45) return '刚刚'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return '1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

export function normalizeNeedsMeItems(items: readonly NeedsMeItem[]): NeedsMeItem[] {
  const map = new Map<string, NeedsMeItem>()
  for (const item of items) {
    if (item === null || typeof item !== 'object' || typeof item.key !== 'string') continue
    map.set(item.key, item)
  }
  return [...map.values()].sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key))
}

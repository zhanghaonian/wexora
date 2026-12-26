/**
 * 子智能体委派卡纯逻辑（归属匹配、状态文案、摘要与时长格式化），与 DOM 解耦便于单测。
 */

export interface SubagentDetailItem {
  childSessionId: string
  parentSessionId: string
  label: string
  role: string
  model: string
  provider: string
  status: string
  activity: string
  tokens: number
  cost: number
  turn?: number
  parentToolCallId: string
  createdAt: number
  updatedAt: number
  durationMs: number
  text: string
  finalText: string
  hasChildren: boolean
}

export type DelegationTone = 'running' | 'done' | 'error' | 'aborted' | 'idle'

export function childIdsFromResultText(text: string): string[] {
  const ids = new Set<string>()
  for (const match of text.matchAll(/"childSessionId"\s*:\s*"([^"]+)"/g)) {
    if (ids.size < 16) ids.add(match[1]!)
  }
  for (const match of text.matchAll(/\b(s-[a-z0-9]+-[a-z0-9]+)\b/gi)) {
    if (ids.size < 16) ids.add(match[1]!)
  }
  return [...ids]
}

/**
 * 把后端 `subagent.details` 的子会话归属到当前这张委派卡：
 *   1. 优先精确匹配 `parentToolCallId === callId`（多卡并发也不串卡）；
 *   2. 旧数据 / 无 callId 时按结果文本里的 childSessionId 匹配；
 *   3. 单 `task` 再按任务摘要前缀兜底；都不中返回空数组交给结果原文视图。
 */
export function filterDelegationChildren(
  all: readonly SubagentDetailItem[],
  opts: { callId?: string; toolName: string; resultText: string; promptPreview?: string },
): SubagentDetailItem[] {
  const byCreated = (a: SubagentDetailItem, b: SubagentDetailItem): number => a.createdAt - b.createdAt
  if (opts.callId !== undefined && opts.callId.length > 0) {
    const exact = all.filter((item) => item.parentToolCallId === opts.callId)
    if (exact.length > 0) return exact.sort(byCreated)
  }
  const ids = new Set(childIdsFromResultText(opts.resultText))
  if (ids.size > 0) {
    const byResult = all.filter((item) => ids.has(item.childSessionId))
    if (byResult.length > 0) return byResult.sort(byCreated)
  }
  if (opts.toolName === 'task' && typeof opts.promptPreview === 'string') {
    const prefix = opts.promptPreview.replace(/\s+/g, ' ').trim().slice(0, 16)
    if (prefix.length >= 6) {
      const byPrompt = all.filter(
        (item) => (item.parentToolCallId === undefined || item.parentToolCallId.length === 0) && item.label.includes(prefix),
      )
      if (byPrompt.length > 0) return byPrompt.sort(byCreated).slice(0, 1)
    }
  }
  return []
}

export function childStatusBadge(item: SubagentDetailItem, optimisticStopped = false): { label: string; tone: DelegationTone } {
  if (optimisticStopped || item.status === 'aborted') return { label: '已停止', tone: 'aborted' }
  if (item.status === 'running' || item.activity === 'running') {
    if ((item.turn === undefined || item.turn === 0) && item.text.trim().length === 0) return { label: '启动中', tone: 'running' }
    return { label: '运行中', tone: 'running' }
  }
  if (item.status === 'error') return { label: '失败', tone: 'error' }
  if (item.status === 'done') return { label: '已完成', tone: 'done' }
  return { label: '空闲', tone: 'idle' }
}

export function overallDelegationState(
  running: boolean,
  toolFailed: boolean,
  children: readonly SubagentDetailItem[],
  resultText: string,
  optimisticStopped: ReadonlySet<string> = new Set(),
): { state: string; label: string } {
  if (running) {
    const done = children.filter((c) => childStatusBadge(c, optimisticStopped.has(c.childSessionId)).tone === 'done').length
    if (children.length > 1) return { state: 'running', label: `运行中 ${done}/${children.length}` }
    return { state: 'running', label: '运行中' }
  }
  const tones = children.map((c) => childStatusBadge(c, optimisticStopped.has(c.childSessionId)).tone)
  if (tones.length > 0 && tones.every((t) => t === 'aborted')) return { state: 'aborted', label: '已取消' }
  const hasError = toolFailed || tones.includes('error')
  const hasAborted = tones.includes('aborted') || /子智能体已取消|已中止|aborted/i.test(resultText)
  if (children.length > 1 && tones.some((t) => t === 'done') && (hasError || hasAborted)) {
    return { state: 'partial', label: `部分完成 ${tones.filter((t) => t === 'done').length}/${children.length}` }
  }
  if (hasAborted && !hasError) return { state: 'aborted', label: '已取消' }
  if (hasError) return { state: 'error', label: '失败' }
  return { state: 'done', label: '已完成' }
}

export function summarizeArgs(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'task' && typeof args.role === 'string' && args.role.trim().length > 0) {
    const desc = typeof args.description === 'string' ? args.description.trim() : ''
    return desc.length > 0 ? `${args.role.trim()} · ${desc}` : args.role.trim()
  }
  if (typeof args.description === 'string' && args.description.trim().length > 0) return args.description.trim()
  if (Array.isArray(args.tasks)) {
    const first = args.tasks[0] as { description?: unknown } | undefined
    const firstDesc = first !== null && typeof first === 'object' && typeof first.description === 'string' ? first.description : ''
    return `${args.tasks.length} 个并行子任务${firstDesc.length > 0 ? `（${firstDesc.slice(0, 20)} 等）` : ''}`
  }
  if (Array.isArray(args.roles)) {
    const names = args.roles
      .map((r) => (r !== null && typeof r === 'object' && typeof (r as { name?: unknown }).name === 'string' ? (r as { name: string }).name : ''))
      .filter(Boolean)
      .slice(0, 3)
    return `${args.roles.length} 个角色协作${names.length > 0 ? `：${names.join('、')}` : ''}`
  }
  if (typeof args.task === 'string' && args.task.trim().length > 0) return args.task.trim().slice(0, 80)
  if (typeof args.prompt === 'string') return args.prompt.trim().split('\n')[0]?.slice(0, 80) ?? ''
  return '委派任务'
}

export function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 1) return '<1s'
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s === 0 ? `${m}m` : `${m}m ${s}s`
}

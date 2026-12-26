/**
 * 上下文占用明细与一键 /compact 的纯计算（便于单测）。
 */

export interface UsageLike {
  usedTokens: number
  window: number
  compactAt?: number
  estimated?: boolean
  breakdown?: Array<{ kind: string; tokens: number }>
}

export interface PressureLike {
  pressureTokens?: number
  projectedTokens?: number
  contextWindow?: number
}

export interface BreakdownRow {
  kind: string
  label: string
  tokens: number
  color: string
}

const KIND_LABEL: Record<string, string> = {
  system: '系统提示与规则',
  tools: '工具定义',
  history: '对话历史与摘要',
  user: '本轮用户输入',
}

const KIND_COLOR: Record<string, string> = {
  system: 'var(--dsw-static-neutral-bluish-400, #979da6)',
  tools: '#a78bfa',
  history: 'var(--dsw-static-blue-450, #4d93f8)',
  user: 'var(--dsw-static-green-400, #4ed17e)',
}

export function formatTokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(tokens))
  if (n < 1000) return String(n)
  if (n < 1_000_000) {
    const v = (n / 1000).toFixed(1)
    return `${v.endsWith('.0') ? v.slice(0, -2) : v}k`
  }
  const v = (n / 1_000_000).toFixed(2)
  return `${v.replace(/\.0+$|(\.\d)0$/, '$1')}M`
}

export function occupancyPercent(usedTokens: number, contextWindow: number): number {
  if (!(contextWindow > 0)) return 0
  return Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100)))
}

export function pressureReading(pressure: PressureLike | undefined): { usedTokens: number; contextWindow: number } | null {
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  const win = pressure?.contextWindow
  if (used === undefined || win === undefined || !(win > 0)) return null
  return { usedTokens: used, contextWindow: win }
}

export function normalizeBreakdownRows(
  breakdown: Array<{ kind: string; tokens: number }> | undefined,
  officialFallback?: { systemTokens?: number; toolsTokens?: number; messageTokens?: number } | undefined,
): BreakdownRow[] {
  if (Array.isArray(breakdown) && breakdown.length > 0) {
    return breakdown
      .filter((item) => item.tokens > 0)
      .map((item) => ({
        kind: item.kind,
        label: KIND_LABEL[item.kind] ?? item.kind,
        tokens: item.tokens,
        color: KIND_COLOR[item.kind] ?? KIND_COLOR.history,
      }))
  }
  if (officialFallback !== undefined) {
    return [
      { kind: 'system', tokens: officialFallback.systemTokens ?? 0 },
      { kind: 'tools', tokens: officialFallback.toolsTokens ?? 0 },
      { kind: 'history', tokens: officialFallback.messageTokens ?? 0 },
    ]
      .filter((item) => item.tokens > 0)
      .map((item) => ({
        ...item,
        label: item.kind === 'history' ? '对话与消息' : KIND_LABEL[item.kind] ?? item.kind,
        color: KIND_COLOR[item.kind] ?? KIND_COLOR.history,
      }))
  }
  return []
}

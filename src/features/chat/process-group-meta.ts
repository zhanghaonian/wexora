/**
 * U-5 / U-6：过程组标题元信息与订阅收窄的纯函数工具（不依赖 React，方便单测）。
 */

export interface TurnMetrics {
  totalMs?: number
  modelMs?: number
  toolMs?: number
  costUsd?: number
}

export function formatSecondsCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s'
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatCostUsd(costUsd: number): string {
  return `$${costUsd.toFixed(4)}`
}

export interface GroupMetaLabels {
  groupCounts: (tools: number, reasoning: number) => string
  modelTime: (s: string) => string
  toolTime: (s: string) => string
  turnCost: (c: string) => string
}

/**
 * 组头副标题段：`3 工具 / 2 段思考 · 模型 4.2s · 工具 1.8s · $0.0031`。
 * 后端分段耗时缺失时回落显示总耗时 `durationFallbackText`。
 */
export function buildGroupMetaParts(
  input: { toolCount: number; reasoningCount: number; running: boolean; metrics: TurnMetrics; durationFallbackText?: string },
  labels: GroupMetaLabels,
): string[] {
  const parts: string[] = []
  if (input.toolCount > 0 || input.reasoningCount > 0 || !input.running) {
    parts.push(labels.groupCounts(input.toolCount, input.reasoningCount))
  }
  const hasBreakdown =
    (input.metrics.modelMs !== undefined && input.metrics.modelMs > 0) ||
    (input.metrics.toolMs !== undefined && input.metrics.toolMs > 0)
  if (input.metrics.modelMs !== undefined && input.metrics.modelMs > 0) {
    parts.push(labels.modelTime(formatSecondsCompact(input.metrics.modelMs)))
  }
  if (input.metrics.toolMs !== undefined && input.metrics.toolMs > 0) {
    parts.push(labels.toolTime(formatSecondsCompact(input.metrics.toolMs)))
  }
  if (input.metrics.costUsd !== undefined && input.metrics.costUsd > 0) {
    parts.push(labels.turnCost(formatCostUsd(input.metrics.costUsd)))
  }
  if (!hasBreakdown && input.durationFallbackText !== undefined && input.durationFallbackText.length > 0) {
    parts.push(input.durationFallbackText)
  }
  return parts
}

export interface TurnNodeSelection {
  keys: string[]
  nodes: unknown[]
  blocks: unknown[]
  statuses: unknown[]
}

/**
 * 自定义 `useSession` 相等函数（U-6）：
 * 仅当本轮相关节点的 key 集合、node 引用、blocks 引用或 status 变化时才返回 false。
 * 其它轮次的流式 token 不会触发本组重渲染；同轮「仅 blocks 内容更新」（原地改 Map）也会重算。
 */
export function sameTurnSelection(a: TurnNodeSelection | undefined, b: TurnNodeSelection | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.keys.length !== b.keys.length) return false
  for (let i = 0; i < a.keys.length; i += 1) {
    if (a.keys[i] !== b.keys[i]) return false
    if (a.nodes[i] !== b.nodes[i]) return false
    if (a.blocks[i] !== b.blocks[i]) return false
    if (a.statuses[i] !== b.statuses[i]) return false
  }
  return true
}

export type ToolCardHint = 'terminal' | 'diff' | 'search' | 'web'

/**
 * U-16：工具卡片变体的声明式启发（MCP 工具剥掉 mcp__server__ 前缀后按能力关键词分类）。
 * 供前端图标 / 预览提示与后端 view 回退使用，不篡改工具原名。
 */
export function inferToolCardHint(
  name: string,
  sample?: { args?: unknown; output?: unknown },
): ToolCardHint | undefined {
  const short = name.toLowerCase().replace(/^mcp__[^_]+__/, '')
  if (/search|grep|find_code|code_search|lookup/.test(short)) return 'search'
  if (/web_search|web_fetch|http|fetch_url|browse|browser_open/.test(short)) return 'web'
  if (/patch|edit|write|replace/.test(short)) return 'diff'
  if (/command|shell|exec|bash|run_script|terminal/.test(short)) return 'terminal'
  return undefined
}

interface TurnKeysBucket {
  size: number
  orderLen: number
  byTurn: Map<number, string[]>
}

const turnKeysCache = new WeakMap<object, TurnKeysBucket>()

/**
 * 取某个 turn 在 `order` 里的全部节点 key（按 order 顺序）。
 * 按 `nodeStore` Map 引用 + size + order.length 缓存索引：节点数不变时 O(1) 命中 Map 再 O(k) 取本组 keys，
 * 避免每个过程组每次订阅回调都 O(M) 全表扫描。
 */
export function turnKeysOf(order: readonly string[], nodeStore: any, turn: number | undefined): string[] {
  if (turn === undefined || nodeStore === undefined || typeof nodeStore.get !== 'function') return []
  let bucket = turnKeysCache.get(nodeStore as object)
  const size = typeof nodeStore.size === 'number' ? nodeStore.size : -1
  if (bucket === undefined || bucket.size !== size || bucket.orderLen !== order.length) {
    bucket = { size, orderLen: order.length, byTurn: new Map<number, string[]>() }
    turnKeysCache.set(nodeStore as object, bucket)
  }
  const cached = bucket.byTurn.get(turn)
  if (cached !== undefined) return cached
  const keys: string[] = []
  for (const key of order) {
    const candidate = nodeStore.get(key) as
      | { location?: { kind?: string; turn?: { turn?: unknown } }; data?: { turn?: unknown } }
      | undefined
    if (candidate === undefined) continue
    const loc = candidate.location
    const coordTurn =
      loc !== undefined && (loc.kind === 'step' || loc.kind === 'turn') && typeof loc.turn?.turn === 'number'
        ? loc.turn.turn
        : typeof candidate.data?.turn === 'number'
          ? candidate.data.turn
          : undefined
    if (coordTurn === turn) keys.push(key)
  }
  bucket.byTurn.set(turn, keys)
  return keys
}

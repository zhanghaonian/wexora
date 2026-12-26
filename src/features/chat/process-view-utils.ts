/**
 * 对话过程展示的纯逻辑（不依赖 React，便于 node 环境单测）。
 *
 * 交互模型：
 *   - 不提供「简洁 / 含思考 / 完整过程」档位切换；
 *   - 运行中过程组默认展开，按步骤时序展示完整过程（思考、过程正文、工具）；
 *   - 组内每个步骤把 reasoning 排在前面，再排该步骤的进度正文与工具，避免后端
 *     blocks 出现 [text, reasoning] 时思考落到正文下方；
 *   - 最终结论只取结论步骤的 text/image 块，独立渲染在过程组下方，不与过程混排；
 *   - 回合结束后过程组默认折叠成摘要行，只展示结论（用户仍可手动展开过程）。
 */

export interface ToolItemRef {
  key: string
  callId: string
  name: string
}

export type ProcessItem =
  | { kind: 'reasoning'; key: string; text: string }
  | { kind: 'blocks'; key: string; blocks: unknown[] }
  | { kind: 'tool'; key: string; callId: string; name: string }

export interface StepInput {
  nodeKey: string
  step: number
  blocks: readonly unknown[]
}

export interface ToolNodeLike {
  key: string
  kind?: string
  anchorSeq?: number
  location?: { kind?: string; turn?: { turn?: unknown }; step?: { step?: unknown } }
  data?: { turn?: unknown; step?: unknown; root?: { callId?: string; name?: unknown; call?: { name?: unknown } } }
}

export function toolNodeKeyOf(callId: string): string {
  return `${'tool-call'.length}:tool-call${callId}`
}

interface CoordLike {
  location?: { kind?: string; turn?: { turn?: unknown }; step?: { step?: unknown } }
  data?: { turn?: unknown; step?: unknown }
}

export function coordinatesOf(node: CoordLike | undefined): { turn?: number; step?: number } {
  if (node === undefined) return {}
  const loc = node.location
  const locTurn =
    loc !== undefined && (loc.kind === 'step' || loc.kind === 'turn') && typeof loc.turn?.turn === 'number'
      ? loc.turn.turn
      : undefined
  const locStep =
    loc !== undefined && loc.kind === 'step' && typeof loc.step?.step === 'number' ? loc.step.step : undefined
  return {
    turn: locTurn ?? (typeof node.data?.turn === 'number' ? node.data.turn : undefined),
    step: locStep ?? (typeof node.data?.step === 'number' ? node.data.step : undefined),
  }
}

/** 判断 blocks 中是否包含非空 text 或 image（可作为结论展示的内容）。 */
export function hasConclusionBlocks(blocks: readonly unknown[]): boolean {
  return blocks.some((block) => {
    const b = block as { kind?: unknown; text?: unknown; attachment?: unknown } | undefined
    if (b === undefined) return false
    if (b.kind === 'text') return typeof b.text === 'string' && b.text.trim() !== ''
    if (b.kind === 'image') return true
    return false
  })
}

/** 结论区 blocks：只保留非空 text 与 image，维持原始相对顺序，过滤 reasoning / tool-call。 */
export function selectConclusionBlocks(blocks: readonly unknown[]): unknown[] {
  return blocks.filter((block) => {
    const b = block as { kind?: unknown; text?: unknown } | undefined
    if (b === undefined) return false
    if (b.kind === 'text') return typeof b.text === 'string' && b.text.trim() !== ''
    return b.kind === 'image'
  })
}

/**
 * 选择结论节点：优先最后一个有 text/image 内容的 assistant-step；
 * 若全部步骤都没有正文（例如只有工具后被中断），回退到最后一个 step。
 */
export function pickConclusionNodeKey(steps: readonly StepInput[]): string | undefined {
  if (steps.length === 0) return undefined
  const sorted = [...steps].sort((a, b) => a.step - b.step)
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (hasConclusionBlocks(sorted[i].blocks)) return sorted[i].nodeKey
  }
  return sorted[sorted.length - 1].nodeKey
}

/** 收集整轮所有工具的引用（用于步骤内未在 blocks 显式出现的工具兜底）。 */
export function toolsByStepForTurn(
  order: readonly string[],
  nodeStore: any,
  turn: number,
): Map<number, ToolItemRef[]> {
  const map = new Map<number, ToolItemRef[]>()
  if (nodeStore === undefined || typeof nodeStore.get !== 'function') return map
  const list: Array<ToolItemRef & { step: number; seq: number }> = []
  for (const key of order) {
    const node = nodeStore.get(key) as ToolNodeLike | undefined
    if (node === undefined || node.kind !== 'tool-call') continue
    const coords = coordinatesOf(node)
    if (coords.turn !== turn) continue
    const root = node.data?.root
    list.push({
      key,
      callId: String(root?.callId ?? ''),
      name: String(root?.name ?? root?.call?.name ?? ''),
      step: coords.step ?? 0,
      seq: typeof node.anchorSeq === 'number' ? node.anchorSeq : 0,
    })
  }
  list.sort((a, b) => a.step - b.step || a.seq - b.seq)
  for (const item of list) {
    const entry: ToolItemRef = { key: item.key, callId: item.callId, name: item.name }
    const arr = map.get(item.step)
    if (arr === undefined) map.set(item.step, [entry])
    else arr.push(entry)
  }
  return map
}

/**
 * 组装过程组条目（不含结论步骤的正文）：
 *   - 步骤按 step 升序；
 *   - 每个步骤内部：reasoning 段优先，随后是该步骤非结论的 text/image 段与工具段（按 blocks 顺序）；
 *   - 未被 blocks 覆盖的剩余工具紧随本步骤末尾，不会串到下一步思考之后。
 */
export function collectTurnProcessItems(
  steps: readonly StepInput[],
  conclusionNodeKey: string | undefined,
  toolsByStep: ReadonlyMap<number, ToolItemRef[]>,
): ProcessItem[] {
  const sorted = [...steps].sort((a, b) => a.step - b.step)
  const out: ProcessItem[] = []

  for (const step of sorted) {
    const stepTools = toolsByStep.get(step.step) ?? []
    const queueByCallId = new Map<string, ToolItemRef[]>()
    for (const t of stepTools) {
      if (t.callId === '') continue
      const arr = queueByCallId.get(t.callId)
      if (arr === undefined) queueByCallId.set(t.callId, [t])
      else arr.push(t)
    }

    const reasoningItems: ProcessItem[] = []
    const sequenceItems: ProcessItem[] = []
    let bodyBuffer: unknown[] = []
    let bodyStart = 0
    const consumedToolKeys = new Set<string>()
    const isConclusion = step.nodeKey === conclusionNodeKey

    const flushBody = (): void => {
      if (bodyBuffer.length === 0) return
      sequenceItems.push({
        kind: 'blocks',
        key: `b:${step.nodeKey}:${String(bodyStart)}`,
        blocks: bodyBuffer,
      })
      bodyBuffer = []
    }

    for (let index = 0; index < step.blocks.length; index += 1) {
      const block = step.blocks[index] as { kind?: unknown; text?: unknown; callId?: unknown } | undefined
      if (block === undefined || block === null) continue
      if (block.kind === 'reasoning') {
        if (typeof block.text !== 'string' || block.text.trim() === '') continue
        flushBody()
        reasoningItems.push({
          kind: 'reasoning',
          key: `r:${step.nodeKey}:${String(index)}`,
          text: block.text,
        })
        continue
      }
      if (block.kind === 'tool-call') {
        flushBody()
        const callId = typeof block.callId === 'string' ? block.callId : ''
        if (callId === '') continue
        const queue = queueByCallId.get(callId)
        const matched = queue?.find((t) => !consumedToolKeys.has(t.key))
        const key = matched?.key ?? toolNodeKeyOf(callId)
        if (matched !== undefined) consumedToolKeys.add(matched.key)
        sequenceItems.push({
          kind: 'tool',
          key,
          callId,
          name: matched?.name ?? '',
        })
        continue
      }
      if (block.kind === 'text') {
        if (isConclusion) continue
        if (typeof block.text !== 'string' || block.text.trim() === '') continue
      }
      if (block.kind === 'image' || block.kind === 'text') {
        if (bodyBuffer.length === 0) bodyStart = index
        bodyBuffer.push(block)
      }
    }
    flushBody()

    for (const tool of stepTools) {
      if (consumedToolKeys.has(tool.key)) continue
      if (sequenceItems.some((item) => item.kind === 'tool' && item.callId === tool.callId)) continue
      consumedToolKeys.add(tool.key)
      sequenceItems.push({ kind: 'tool', key: tool.key, callId: tool.callId, name: tool.name })
    }

    out.push(...reasoningItems, ...sequenceItems)
  }

  return out
}

interface TurnStepsIndex {
  size: number
  orderLength: number
  turns: Set<number>
}

const indexStore = new WeakMap<object, TurnStepsIndex>()

/** 缓存「在 order 中存在可见 assistant-step 的 turn 集合」，供 tool-call 座位 O(1) 判断是否被过程组接管。 */
export function assistantTurnsOf(order: readonly string[], nodeStore: any): Set<number> {
  const size = typeof nodeStore?.size === 'number' ? nodeStore.size : -1
  const cached = indexStore.get(order as object)
  if (cached !== undefined && cached.size === size && cached.orderLength === order.length) return cached.turns

  const turns = new Set<number>()
  if (nodeStore !== undefined && typeof nodeStore.get === 'function') {
    for (const key of order) {
      const node = nodeStore.get(key) as ToolNodeLike | undefined
      if (node === undefined || node.kind !== 'assistant-step') continue
      const turn = coordinatesOf(node).turn
      if (turn !== undefined) turns.add(turn)
    }
  }
  indexStore.set(order as object, { size, orderLength: order.length, turns })
  return turns
}

import { describe, expect, it } from 'vitest'
import {
  assistantTurnsOf,
  collectTurnProcessItems,
  pickConclusionNodeKey,
  selectConclusionBlocks,
  toolsByStepForTurn,
} from '../process-view-utils'
import { computeMenuPosition } from '../model-select-utils'

describe('结论选择与过程筛选', () => {
  it('结论取最后一个含正文/图片的 step，只保留 text 与 image，排除 reasoning', () => {
    const steps = [
      { nodeKey: 's1', step: 1, blocks: [{ kind: 'text', text: '进度1' }, { kind: 'reasoning', text: '想1' }] },
      { nodeKey: 's2', step: 2, blocks: [{ kind: 'text', text: '最终结论' }, { kind: 'reasoning', text: '后补思考' }] },
      { nodeKey: 's3', step: 3, blocks: [{ kind: 'reasoning', text: '空正文步骤思考' }] },
    ]
    const key = pickConclusionNodeKey(steps)
    expect(key).toBe('s2')
    expect(selectConclusionBlocks(steps[1].blocks)).toEqual([{ kind: 'text', text: '最终结论' }])
  })
})

describe('过程组条目顺序与折叠内容', () => {
  it('后端 blocks 为 [text, reasoning, tool] 时，组内仍先排思考再排正文/工具，绝不把思考放到正文下方', () => {
    const steps = [
      {
        nodeKey: 's1',
        step: 1,
        blocks: [
          { kind: 'text', text: '中间进度说明' },
          { kind: 'reasoning', text: '第一步思考' },
          { kind: 'tool-call', callId: 'c1' },
        ],
      },
      {
        nodeKey: 's2',
        step: 2,
        blocks: [
          { kind: 'text', text: '最终结论' },
          { kind: 'reasoning', text: '第二步思考' },
        ],
      },
    ]
    const items = collectTurnProcessItems(steps, 's2', new Map([[1, [{ key: 't1', callId: 'c1', name: 'read' }]]]))
    // 步骤1：思考在最前，随后进度正文与工具；步骤2：思考进入组内（折叠时隐藏），结论正文不进组
    expect(items.map((i) => i.kind)).toEqual(['reasoning', 'blocks', 'tool', 'reasoning'])
    expect((items[1] as { blocks: unknown[] }).blocks).toEqual([{ kind: 'text', text: '中间进度说明' }])
  })

  it('纯文本无思考无工具的轮次过程条目为空（不渲染空过程组），结论正文完整', () => {
    const blocks = [{ kind: 'text', text: '直接回答内容' }]
    const items = collectTurnProcessItems([{ nodeKey: 's1', step: 1, blocks }], 's1', new Map())
    expect(items).toEqual([])
    expect(selectConclusionBlocks(blocks)).toEqual(blocks)
  })

  it('未被 blocks 覆盖的工具归入对应 step 末尾，不串到下一步思考之后；工具归属按轮判断', () => {
    const nodes = new Map<string, any>([
      ['a1', { key: 'a1', kind: 'assistant-step', location: { kind: 'step', turn: { turn: 1 }, step: { step: 1 } } }],
      ['t1', { key: 't1', kind: 'tool-call', anchorSeq: 5, data: { root: { callId: 'c1', name: 'bash' } }, location: { kind: 'step', turn: { turn: 1 }, step: { step: 1 } } }],
      ['a2', { key: 'a2', kind: 'assistant-step', location: { kind: 'step', turn: { turn: 1 }, step: { step: 2 } } }],
    ])
    const order = ['a1', 't1', 'a2']
    const tools = toolsByStepForTurn(order, nodes, 1)
    const items = collectTurnProcessItems(
      [
        { nodeKey: 'a1', step: 1, blocks: [{ kind: 'reasoning', text: '思考1' }] },
        { nodeKey: 'a2', step: 2, blocks: [{ kind: 'reasoning', text: '思考2' }, { kind: 'text', text: '结论' }] },
      ],
      'a2',
      tools,
    )
    expect(items.map((i) => i.kind)).toEqual(['reasoning', 'tool', 'reasoning'])
    expect(assistantTurnsOf(order, nodes).has(1)).toBe(true)
    expect(assistantTurnsOf(order, nodes).has(99)).toBe(false)
  })
})

describe('模型选择弹层视口坐标', () => {
  it('底部触发器向上展开：只给 bottom 边距，宽度与水平位置限制在视口内', () => {
    const pos = computeMenuPosition({ left: 700, right: 860, top: 760, bottom: 788, width: 160 }, 1000, 850)
    expect(pos.above).toBe(true)
    expect(pos.edgeOffset).toBe(850 - 760 + 8)
    expect(pos.left).toBeGreaterThanOrEqual(12)
    expect(pos.left + pos.width).toBeLessThanOrEqual(1000 - 12)
    expect(pos.maxHeight).toBeLessThanOrEqual(440)
    expect(pos.maxHeight).toBeGreaterThanOrEqual(120)
  })

  it('上方空间不足的顶部触发器向下展开，不会被压成 0 高度', () => {
    const pos = computeMenuPosition({ left: 20, right: 180, top: 20, bottom: 48, width: 160 }, 1000, 850)
    expect(pos.above).toBe(false)
    expect(pos.edgeOffset).toBe(48 + 8)
    expect(pos.maxHeight).toBeGreaterThanOrEqual(120)
  })
})

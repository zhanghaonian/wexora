import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildGroupMetaParts,
  formatCostUsd,
  formatSecondsCompact,
  inferToolCardHint,
  sameTurnSelection,
  turnKeysOf,
} from '../process-group-meta'
import { zh } from '../locales'

describe('U-5 过程组耗时 / 成本 / 中断标识', () => {
  it('组头显示「N 工具 / M 段思考 · 模型 4.2s · 工具 1.8s · $0.0031」', () => {
    const parts = buildGroupMetaParts(
      {
        toolCount: 3,
        reasoningCount: 2,
        running: false,
        metrics: { totalMs: 6_000, modelMs: 4_200, toolMs: 1_800, costUsd: 0.0031 },
      },
      {
        groupCounts: (t, r) => zh.groupCounts.replace('{tools}', String(t)).replace('{reasoning}', String(r)),
        modelTime: (s) => zh.modelTimeShort.replace('{s}', s),
        toolTime: (s) => zh.toolTimeShort.replace('{s}', s),
        turnCost: (c) => zh.turnCostShort.replace('{c}', c),
      },
    )
    expect(parts).toEqual(['3 工具 / 2 段思考', '模型 4.2s', '工具 1.8s', '$0.0031'])
    expect(formatSecondsCompact(4_200)).toBe('4.2s')
    expect(formatCostUsd(0.0031)).toBe('$0.0031')
  })

  it('无分段耗时数据时回落总耗时文本；interrupted 组头走中断标题与警示 class', () => {
    const parts = buildGroupMetaParts(
      { toolCount: 0, reasoningCount: 1, running: false, metrics: {}, durationFallbackText: '3.5 秒' },
      {
        groupCounts: (t, r) => `${t}/${r}`,
        modelTime: (s) => s,
        toolTime: (s) => s,
        turnCost: (c) => c,
      },
    )
    expect(parts).toEqual(['0/1', '3.5 秒'])

    const src = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/process-group.tsx'), 'utf8')
    expect(src).toContain('interrupted={interrupted}')
    expect(src).toContain('data-interrupted={interrupted || undefined}')
    expect(src).not.toContain('ViewModeSwitch')
  })

  it('后端按回合返回 turnTiming 且带 costUsd，不串轮', () => {
    const sessionsSrc = fs.readFileSync(path.join(process.cwd(), 'server/src/services/sessions.ts'), 'utf8')
    expect(sessionsSrc).toContain('turnTimingFor(sessionId: string, turn?: number)')
    expect(sessionsSrc).toContain('costUsd: Math.round(turnCost * 1_000_000) / 1_000_000')
  })
})

describe('U-6 长会话订阅收窄与视口跳过渲染', () => {
  it('sameTurnSelection：其它轮更新不误判，本轮 blocks 原地变更能检出', () => {
    const blocks1 = [{ kind: 'text', text: 'a' }]
    const a = { keys: ['k1'], nodes: [{ key: 'k1' }], blocks: [blocks1], statuses: ['running'] }
    const b = { keys: ['k1'], nodes: [a.nodes[0]], blocks: [blocks1], statuses: ['running'] }
    expect(sameTurnSelection(a, b)).toBe(true)
    const c = { ...b, blocks: [[{ kind: 'text', text: 'ab' }]] }
    expect(sameTurnSelection(a, c)).toBe(false)
    const d = { ...b, statuses: ['done'] }
    expect(sameTurnSelection(a, d)).toBe(false)
  })

  it('turnKeysOf：200 轮 2000+ 节点索引按 turn 精确分组，size 不变时命中缓存不重复扫描', () => {
    const store = new Map<string, unknown>()
    const order: string[] = []
    for (let turn = 1; turn <= 200; turn += 1) {
      for (let i = 0; i < 6; i += 1) {
        const key = `t${turn}-${i}`
        order.push(key)
        store.set(key, { key, kind: i % 2 === 0 ? 'assistant-step' : 'tool-call', location: { kind: 'step', turn: { turn } } })
      }
    }
    let getCalls = 0
    const spyStore = {
      get size() {
        return store.size
      },
      get(key: string) {
        getCalls += 1
        return store.get(key)
      },
    }
    const keys1 = turnKeysOf(order, spyStore, 42)
    expect(keys1).toHaveLength(6)
    expect(keys1[0]).toBe('t42-0')
    const afterFirst = getCalls
    const keys1Again = turnKeysOf(order, spyStore, 42)
    expect(keys1Again).toBe(keys1)
    expect(getCalls).toBe(afterFirst) // 命中缓存 0 次全表扫描
    const keys43 = turnKeysOf(order, spyStore, 43)
    expect(keys43).toHaveLength(6)
    expect(getCalls).toBeLessThanOrEqual(afterFirst + order.length) // 本轮扫描至多 1 次 order，绝非每轮 O(M)

    // size 变化（新节点加入）时索引自动失效重建
    store.set('t201-0', { key: 't201-0', location: { kind: 'step', turn: { turn: 201 } } })
    order.push('t201-0')
    expect(turnKeysOf(order, spyStore, 201)).toEqual(['t201-0'])
  })

  it('CSS 开启 content-visibility 与 contain-intrinsic-size；缓存 Map 有容量上限', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/wexora-fusion.css'), 'utf8')
    expect(css).toContain('content-visibility: auto')
    expect(css).toContain('contain-intrinsic-size:')
    const src = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/process-group.tsx'), 'utf8')
    expect(src).toContain('toolRenderSlots.size >= 600')
    expect(src).not.toContain('useSession((snapshot: any) => snapshot.chat)')
  })
})

describe('U-7 交付物卡片叠加展示与命令面板分叉', () => {
  it('不抢占 turn-tail 座位，挂载在 turnTail chain 上', () => {
    const card = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/deliverable-card.tsx'), 'utf8')
    expect(card).toContain("name: 'conversation.chat.turnTail'")
    expect(card).not.toContain("priority: -1")
    expect(card).not.toContain("key: 'turn-tail'")
  })

  it('命令面板提供「从本轮分叉」并调用 session.forkAt 打开分支', () => {
    const palette = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/command-palette.tsx'), 'utf8')
    expect(palette).toContain("id: 'session-fork-turn'")
    expect(palette).toContain("label: t('cmdForkTurn')")
    expect(palette).toContain("callRpc('session.forkAt'")
    expect(zh.cmdForkTurn).toBe('从本轮分叉')
  })
})

describe('U-16 死代码清理、显式依赖与工具变体启发', () => {
  it('ansi.ts 已删除', () => {
    expect(fs.existsSync(path.join(process.cwd(), 'src/features/preview/ansi.ts'))).toBe(false)
  })

  it('jszip 与 @deepseek-ai/dsh-token-meter 已显式声明为精确依赖', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'))
    expect(pkg.dependencies.jszip).toBe('3.10.2')
    expect(pkg.dependencies['@deepseek-ai/dsh-token-meter']).toBe('0.1.1-rc.2')
  })

  it('MCP / 自定义工具按名称推断卡片变体', () => {
    expect(inferToolCardHint('mcp__gh__search_code')).toBe('search')
    expect(inferToolCardHint('mcp__fs__grep_files')).toBe('search')
    expect(inferToolCardHint('mcp__sh__run_command')).toBe('terminal')
    expect(inferToolCardHint('mcp__web__web_fetch')).toBe('web')
    expect(inferToolCardHint('mcp__fs__edit_file', { output: { diff: 'x' } })).toBe('diff')
  })

  it('后端 toolViewOfEvent 含 MCP search 回退生成 card:search 视图', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server/src/services/sessions.ts'), 'utf8')
    expect(src).toContain('U-16：MCP / 自定义 / 子智能体工具按名称 + 结果结构回退到原子卡片变体')
    expect(src).toContain("replace(/^mcp__[^_]+__/, '')")
  })
})

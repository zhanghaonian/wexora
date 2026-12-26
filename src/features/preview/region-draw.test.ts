import { describe, expect, it } from 'vitest'
import { formatRegionFeedbackMarkdown } from './element-picker'
import {
  DEFAULT_DRAW_COLOR,
  computeArrowHead,
  computeDrawLineWidth,
  normalizeDrawColor,
  normalizeDrawStrokes,
  renderStrokesToContext,
  type DrawContextLike,
} from './region-draw'

function makeMockCtx() {
  const calls: string[] = []
  const ctx: DrawContextLike = {
    lineCap: '',
    lineJoin: '',
    strokeStyle: '',
    lineWidth: 0,
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    beginPath: () => calls.push('beginPath'),
    closePath: () => calls.push('closePath'),
    moveTo: (x, y) => calls.push(`moveTo(${x.toFixed(1)},${y.toFixed(1)})`),
    lineTo: (x, y) => calls.push(`lineTo(${x.toFixed(1)},${y.toFixed(1)})`),
    stroke: () => calls.push('stroke'),
  }
  return { ctx, calls }
}

describe('region-draw 截图圈画纯逻辑', () => {
  it('颜色白名单与笔迹清洗（夹紧坐标、剔除零长误触、限制点数与笔数）', () => {
    expect(normalizeDrawColor('#123456')).toBe(DEFAULT_DRAW_COLOR)
    expect(normalizeDrawColor('#4176e6')).toBe('#4176e6')

    const clean = normalizeDrawStrokes([
      { tool: 'pen', color: 'evil', points: [{ x: -0.5, y: 2 }, { x: 0.5, y: 0.5 }] },
      { tool: 'arrow', color: '#4176e6', points: [{ x: 0.1, y: 0.1 }, { x: 0.1001, y: 0.1001 }] }, // 过近误触
      { tool: 'rect', color: '#4176e6', points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.4 }, { x: 0.6, y: 0.5 }] }, // 取首尾
      { tool: 'unknown', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
      { tool: 'pen', points: [{ x: Number.NaN, y: 0 }, { x: 0.3, y: 0.3 }] }, // 有效点不足 2 个
    ])
    expect(clean).toHaveLength(2)
    expect(clean[0]).toEqual({ tool: 'pen', color: DEFAULT_DRAW_COLOR, points: [{ x: 0, y: 1 }, { x: 0.5, y: 0.5 }] })
    expect(clean[1]!.points).toEqual([{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.5 }])

    const many = Array.from({ length: 100 }, () => ({ tool: 'pen', points: Array.from({ length: 400 }, (_, i) => ({ x: i / 400, y: 0.5 })) }))
    const capped = normalizeDrawStrokes(many)
    expect(capped).toHaveLength(80)
    expect(capped[0]!.points).toHaveLength(300)
  })

  it('computeArrowHead 计算两翼端点角度正确，零长度返回 null', () => {
    const head = computeArrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 20)
    expect(head).not.toBeNull()
    const [w1, w2] = head!
    // 向右箭头，两翼应落在尖端左上方与左下方，距尖端 x 距离约 20*cos(30°)=17.32
    expect(w1.x).toBeCloseTo(100 - 17.3205, 2)
    expect(Math.abs(w1.y)).toBeCloseTo(10, 2)
    expect(w2.x).toBeCloseTo(100 - 17.3205, 2)
    expect(w1.y + w2.y).toBeCloseTo(0, 5)
    expect(computeArrowHead({ x: 5, y: 5 }, { x: 5, y: 5 }, 20)).toBeNull()
  })

  it('renderStrokesToContext 按原图像素宽高映射三种工具且 save/restore 成对', () => {
    const { ctx, calls } = makeMockCtx()
    renderStrokesToContext(
      ctx,
      [
        { tool: 'pen', color: '#e5484d', points: [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }] },
        { tool: 'rect', color: '#4176e6', points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.8 }] },
        { tool: 'arrow', color: '#f59e0b', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
      ],
      200,
      100,
    )
    expect(calls[0]).toBe('save')
    expect(calls[calls.length - 1]).toBe('restore')
    expect(calls).toContain('lineTo(100.0,50.0)')
    expect(calls).toContain('lineTo(200.0,100.0)')
    expect(calls).toContain('closePath')
    expect(calls).toContain('lineTo(200.0,0.0)')
    expect(calls.filter((c) => c === 'stroke')).toHaveLength(3)
    expect(computeDrawLineWidth(200, 100)).toBe(2.5)
    expect(computeDrawLineWidth(4000, 4000)).toBe(12)
  })

  it('formatRegionFeedbackMarkdown 仅在 strokeCount > 0 时附加涂鸦标注说明', () => {
    expect(formatRegionFeedbackMarkdown('http://x/', 400, 200, '改大')).not.toContain('涂鸦标注')
    const md = formatRegionFeedbackMarkdown('http://x/', 400, 200, '改大', 3)
    expect(md).toContain('共 3 笔')
    expect(md).toContain('改大')
  })
})

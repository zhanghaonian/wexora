/**
 * 截图圈画涂鸦纯逻辑（工具/颜色/笔迹类型、归一化坐标清洗、箭头几何与
 * Canvas2D 绘制命令生成），与 React 和真实 DOM 解耦，可在 node 环境单测。
 *
 * 笔迹点统一存 0..1 归一化坐标（相对原图像素宽高），因此无论弹窗里缩放到
 * 什么尺寸预览、最终导出的 PNG 是几倍 DPR，涂鸦都精准落在同一相对位置。
 */

export type DrawTool = 'pen' | 'arrow' | 'rect'

export const DRAW_COLORS = ['#e5484d', '#4176e6', '#f59e0b', '#22a559'] as const
export const DEFAULT_DRAW_COLOR = '#e5484d'

export interface DrawPoint {
  x: number
  y: number
}

export interface DrawStroke {
  tool: DrawTool
  color: string
  points: DrawPoint[]
}

const MAX_STROKES = 80
const MAX_PEN_POINTS = 300

/** 供 CanvasRenderingContext2D 或测试 mock 使用的最小绘制接口。 */
export interface DrawContextLike {
  lineCap: string
  lineJoin: string
  strokeStyle: unknown
  lineWidth: number
  save: () => void
  restore: () => void
  beginPath: () => void
  closePath: () => void
  moveTo: (x: number, y: number) => void
  lineTo: (x: number, y: number) => void
  stroke: () => void
}

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n)

export function normalizeDrawColor(color: string): string {
  return (DRAW_COLORS as readonly string[]).includes(color) ? color : DEFAULT_DRAW_COLOR
}

/** 过滤非法笔迹、夹紧坐标、剔除长度几乎为零的误触，并限制最大笔数。 */
export function normalizeDrawStrokes(input: unknown): DrawStroke[] {
  if (!Array.isArray(input)) return []
  const out: DrawStroke[] = []
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    if (r.tool !== 'pen' && r.tool !== 'arrow' && r.tool !== 'rect') continue
    if (!Array.isArray(r.points)) continue
    const pts: DrawPoint[] = []
    for (const p of r.points) {
      if (p === null || typeof p !== 'object') continue
      const x = Number((p as Record<string, unknown>).x)
      const y = Number((p as Record<string, unknown>).y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      pts.push({ x: clamp01(x), y: clamp01(y) })
      if (r.tool === 'pen' && pts.length >= MAX_PEN_POINTS) break
    }
    if (pts.length < 2) continue
    if (r.tool !== 'pen') {
      // 箭头/矩形只需首尾两点；首尾过近视为误触丢弃
      const first = pts[0]!
      const last = pts[pts.length - 1]!
      if (Math.hypot(last.x - first.x, last.y - first.y) < 0.006) continue
      out.push({
        tool: r.tool,
        color: normalizeDrawColor(typeof r.color === 'string' ? r.color : ''),
        points: [first, last],
      })
    } else {
      out.push({
        tool: 'pen',
        color: normalizeDrawColor(typeof r.color === 'string' ? r.color : ''),
        points: pts,
      })
    }
    if (out.length >= MAX_STROKES) break
  }
  return out
}

/** 计算箭头两翼端点（像素坐标系下计算，避免宽高比扭曲角度）。 */
export function computeArrowHead(
  from: { x: number; y: number },
  to: { x: number; y: number },
  headLength: number,
): [{ x: number; y: number }, { x: number; y: number }] | null {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const len = Math.hypot(dx, dy)
  if (len < 1e-3 || headLength <= 0) return null
  const angle = Math.atan2(dy, dx)
  const spread = Math.PI / 6
  const w1 = angle - spread
  const w2 = angle + spread
  return [
    { x: to.x - headLength * Math.cos(w1), y: to.y - headLength * Math.sin(w1) },
    { x: to.x - headLength * Math.cos(w2), y: to.y - headLength * Math.sin(w2) },
  ]
}

export function computeDrawLineWidth(width: number, height: number): number {
  const base = Math.min(width, height) * 0.0075
  return Math.max(2.5, Math.min(12, base))
}

/** 把全部笔迹绘制到上下文；先画底图再调用本函数即可合成导出图。 */
export function renderStrokesToContext(
  ctx: DrawContextLike,
  strokes: readonly DrawStroke[],
  width: number,
  height: number,
): void {
  const clean = normalizeDrawStrokes(strokes)
  const baseWidth = computeDrawLineWidth(width, height)
  ctx.save()
  try {
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const s of clean) {
      ctx.strokeStyle = s.color
      ctx.lineWidth = s.tool === 'pen' ? baseWidth : baseWidth * 1.05
      ctx.beginPath()
      const p0 = s.points[0]!
      const pn = s.points[s.points.length - 1]!
      const x0 = p0.x * width
      const y0 = p0.y * height
      if (s.tool === 'pen') {
        ctx.moveTo(x0, y0)
        for (let i = 1; i < s.points.length; i++) {
          ctx.lineTo(s.points[i]!.x * width, s.points[i]!.y * height)
        }
        ctx.stroke()
      } else if (s.tool === 'rect') {
        const x1 = pn.x * width
        const y1 = pn.y * height
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y0)
        ctx.lineTo(x1, y1)
        ctx.lineTo(x0, y1)
        ctx.closePath()
        ctx.stroke()
      } else {
        const x1 = pn.x * width
        const y1 = pn.y * height
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        const head = computeArrowHead({ x: x0, y: y0 }, { x: x1, y: y1 }, baseWidth * 4.2)
        if (head !== null) {
          ctx.moveTo(head[0].x, head[0].y)
          ctx.lineTo(x1, y1)
          ctx.lineTo(head[1].x, head[1].y)
        }
        ctx.stroke()
      }
    }
  } finally {
    ctx.restore()
  }
}
